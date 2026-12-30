// covers: function:readPlanApprovalRuntimeRecord
//
// Plan Approval keeps small records in a folder of its own, and most of them
// are only there after something happened: the record of a violation, a request
// to see the plan again, the receipt of an approval nobody gave. A file the
// agent writes in a build, each `next` and each message of the person's asks
// for several of them. What is counted here is what one such call waits for,
// never how long it took: every engine call runs in a process of its own with
// Bun.sleepSync and the looks at the files watched before the engine loads.
//
//   - in a first build and in one the person sent back, a write, a shell line
//     the guard cannot read, `next` and the person's message wait for nothing
//     and answer as before; a write before the approval is refused as before;
//   - a record that was never written is no record, at once;
//   - a record another process keeps replacing is never called missing at once. On
//     Linux and macOS its name is there at every moment. On Windows it can be
//     gone for a moment, to a look and to an open, while its writer's temp
//     stands beside it (measured on Windows Server 2025): a record whose temp
//     is there is waited for, one whose swap ends while the folder is listed is
//     read, and a temp a stopped writer left a minute ago or more holds nobody.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { answer, createCodeGenerationProject, next, openCodeGenerationGate, reply, runNamed, SESSION, writePlan } from "../harness/code-generation-states.ts";
import { readPlanApprovalRuntimeRecord } from "../../core/tools/aidlc-lib.ts";
import { cleanupTestProject, REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const LIB = join(REPO_ROOT, "core", "tools", "aidlc-lib.ts");
const projects: string[] = [];
const folders: string[] = [];
afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop());
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-missing-record-")));
  folders.push(made);
  return made;
}

// Loaded before the engine, in CommonJS so the engine's own imports get the
// watched functions: each sleep, and each look that found a file absent.
const WATCH = `
const fs = require("node:fs");
const { basename } = require("node:path");
const seen = { sleeps: [], absent: [] };
const note = (path) => seen.absent.push(basename(String(path)).replace(/[0-9a-f]{16,}/g, "<id>"));
const { openSync, lstatSync } = fs;
fs.openSync = (path, ...rest) => {
  try { return openSync(path, ...rest); } catch (error) { if (error.code === "ENOENT") note(path); throw error; }
};
fs.lstatSync = (path, ...rest) => {
  try {
    const found = lstatSync(path, ...rest);
    if (found === undefined) note(path);
    return found;
  } catch (error) { if (error.code === "ENOENT") note(path); throw error; }
};
const sleep = Bun.sleepSync;
Bun.sleepSync = (ms) => { seen.sleeps.push(ms); return sleep(ms); };
process.on("exit", () => fs.appendFileSync(process.env.AIDLC_TEST_WATCHED, JSON.stringify(seen) + "\\n"));
`;

interface Watched {
  status: number;
  stdout: string;
  stderr: string;
  sleeps: number[];
  absent: string[];
}

// Every process the call starts is watched: a hook runs in a child of the dispatcher.
function watched(cwd: string, argv: string[], input?: string, extra: Record<string, string> = {}): Watched {
  const dir = folder();
  const watch = join(dir, "watch.cjs");
  const out = join(dir, "seen.json");
  writeFileSync(watch, WATCH);
  const result = spawnSync(process.execPath, argv, {
    cwd, input, encoding: "utf-8",
    env: { ...process.env, ...extra, AIDLC_TEST_WATCHED: out, BUN_OPTIONS: `--preload=${watch.replaceAll("\\", "/")}` },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  const seen = readFileSync(out, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Pick<Watched, "sleeps" | "absent">);
  return {
    status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "",
    sleeps: seen.flatMap((process) => process.sleeps), absent: seen.flatMap((process) => process.absent),
  };
}

const inProject = (proj: string) => ({ CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" });

function guard(proj: string, call: { tool_name: string; tool_input: Record<string, string> }): Watched {
  return watched(proj, [join(proj, ".claude", "hooks", "aidlc-plan-approval-guard.ts")],
    JSON.stringify({ hook_event_name: "PreToolUse", session_id: SESSION, cwd: proj, ...call }), inProject(proj));
}

const write = (proj: string) => guard(proj, { tool_name: "Write", tool_input: { file_path: join(proj, "src", "slugify.ts"), content: "x\n" } });
// A shell line the guard cannot read whole: it is judged as the build.
const unread = (proj: string) => guard(proj, { tool_name: "Bash", tool_input: { command: 'bun test src/slugify.test.ts; echo "EXIT:$?"' } });
const message = (proj: string) => watched(proj, [join(proj, ".claude", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"],
  JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, cwd: proj, prompt: "how far are you?" }), inProject(proj));
const step = (proj: string) => watched(proj, [join(proj, ".claude", "tools", "aidlc-orchestrate.ts"), "next"], undefined, inProject(proj));

function approve(proj: string): void {
  expect(reply(proj, "approve").status).toBe(0);
  const recorded = answer(proj, "Approve Plan");
  expect(recorded.status, recorded.stdout + recorded.stderr).toBe(0);
}

function questionOpen(policy: "strict" | "off"): string {
  const proj = createCodeGenerationProject(policy, "on");
  projects.push(proj);
  next(proj);
  writePlan(proj);
  expect(next(proj).ask_type).toBe("plan-approval");
  return proj;
}

function firstBuild(policy: "strict" | "off"): string {
  const proj = questionOpen(policy);
  approve(proj);
  return proj;
}

// The person sent the built code back; Guard Policy off builds the revised plan
// under the approval they gave before, so its own receipt is never there.
function sentBack(): string {
  const proj = openCodeGenerationGate("off");
  projects.push(proj);
  reply(proj, "Request changes: refuse an empty title");
  const reported = runNamed(proj, "bun .claude/tools/aidlc.ts engine orchestrate report --stage code-generation " +
    "--result rejected --user-input 'Request Changes' --reason 'refuse an empty title'");
  expect(reported.status, reported.stdout + reported.stderr).toBe(0);
  // The attempt after the send-back starts in a later second than the one before.
  Bun.sleepSync(1_100);
  next(proj);
  writePlan(proj, "- [ ] Step 2: refuse an empty title\n");
  return proj;
}

// How often a call slept, once it is shown to have asked for a record that is not there.
function waits(what: string, call: Watched, asked = "violation.json"): number {
  expect(call.absent.some((name) => name.startsWith(asked)), `${what} asked for no ${asked}: ${call.absent.join(" ")}`).toBe(true);
  return call.sleeps.length;
}

describe("a build step does not wait for a record that was never written", () => {
  for (const [name, build] of [
    ["the first build, Guard Policy strict", () => firstBuild("strict")],
    ["the first build, Guard Policy off", () => firstBuild("off")],
    ["a build the person sent back, Guard Policy off", sentBack],
  ] as const) {
    test(name, () => {
      const proj = build();
      expect(next(proj).plan_approval?.status).toBe("approved");
      expect(write(proj).status, "the write that starts the build").toBe(0);
      const file = write(proj);
      const line = unread(proj);
      const again = step(proj);
      const said = message(proj);
      for (const call of [file, line, again, said]) expect(call.status, call.stderr).toBe(0);
      expect(again.stdout).toContain('"status":"approved"');
      expect(said.stdout).toContain("is on record as");
      // One comparison, so a wait at one of them does not hide the others.
      expect({
        "a write": waits("a write", file),
        "a shell line the guard cannot read": waits("a shell line", line),
        next: waits("next", again),
        "the person's message": waits("the person's message", said, "challenge-"),
      }).toEqual({ "a write": 0, "a shell line the guard cannot read": 0, next: 0, "the person's message": 0 });
    });
  }

  test("a write before the approval is refused, without a wait", () => {
    const proj = questionOpen("strict");
    const early = write(proj);
    expect(early.status, early.stdout).toBe(2);
    expect(early.sleeps, `it found absent: ${early.absent.join(" ")}`).toEqual([]);
  });
});

// The record at `path` as Plan Approval's one reader gives it, in a watched
// process; `before` runs before the engine loads, so what it puts on fs holds.
function read(path: string, before = ""): Watched & { record: unknown } {
  const dir = folder();
  const script = join(dir, "read.ts");
  writeFileSync(script, `
    const path = ${JSON.stringify(path)};
    ${before}
    const { readPlanApprovalRuntimeRecord } = await import(${JSON.stringify(LIB)});
    console.log(JSON.stringify({ record: readPlanApprovalRuntimeRecord(path, "record") }));
  `);
  const result = watched(dir, [script]);
  expect(result.status, result.stderr).toBe(0);
  return { ...result, ...JSON.parse(result.stdout) as { record: unknown } };
}

const AS_A_SWAP = [5, 10, 15, 20, 25, 30, 35];

describe("one record of Plan Approval", () => {
  // The temp writeFileAtomic itself leaves beside `path` when it is stopped before its rename.
  function stoppedWriter(path: string, data: string): string {
    const script = join(folder(), "stopped.ts");
    writeFileSync(script, `
      const fs = require("node:fs");
      fs.renameSync = () => process.exit(3);
      const { writeFileAtomic } = await import(${JSON.stringify(LIB)});
      writeFileAtomic(${JSON.stringify(path)}, ${JSON.stringify(data)});
    `);
    const stopped = spawnSync(process.execPath, [script], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(stopped.status, stopped.stderr).toBe(3);
    const left = readdirSync(dirname(path)).filter((name) => name !== basename(path));
    expect(left).toHaveLength(1);
    return join(dirname(path), left[0]);
  }

  test("one that was never written is no record, at once, and so is one whose folder is not there", () => {
    const dir = folder();
    for (const path of [join(dir, "violation.json"), join(dir, "plan-approval", "violation.json")]) {
      const result = read(path);
      expect(result.record).toBeNull();
      expect(result.sleeps).toEqual([]);
    }
  });

  test("one replaced between the open and the checks after it is read again", () => {
    const path = join(folder(), "receipt.json");
    writeFileSync(path, '{"kept":1}');
    // What the check after the open meets when the file it opened was replaced: the name of the old file, gone.
    const result = read(path, `
      const fs = require("node:fs");
      const real = fs.realpathSync;
      let first = true;
      fs.realpathSync = (at, ...rest) => {
        if (first && String(at) === path) {
          first = false;
          throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
        }
        return real(at, ...rest);
      };
    `);
    expect(result.record).toEqual({ kept: 1 });
    expect(result.sleeps).toEqual([5]);
  });

  test("one that is gone while its writer's temp stands beside it is waited for", () => {
    const path = join(folder(), "receipt.json");
    const temp = stoppedWriter(path, '{"new":1}');
    // The writer finishes its rename while the reader waits.
    const result = read(path, `
      const fs = require("node:fs");
      const sleep = Bun.sleepSync;
      Bun.sleepSync = (ms) => {
        if (fs.existsSync(${JSON.stringify(temp)})) fs.renameSync(${JSON.stringify(temp)}, path);
        return sleep(ms);
      };
    `);
    expect(result.record).toEqual({ new: 1 });
    expect(result.sleeps.length).toBeGreaterThan(0);
  });

  test("one whose swap ends while the folder is listed is read, though the listing shows neither name", () => {
    const path = join(folder(), "receipt.json");
    const temp = stoppedWriter(path, '{"new":1}');
    const result = read(path, `
      const fs = require("node:fs");
      const list = fs.readdirSync;
      fs.readdirSync = (at, ...rest) => {
        if (!fs.existsSync(${JSON.stringify(temp)})) return list(at, ...rest);
        fs.renameSync(${JSON.stringify(temp)}, path);
        return [];
      };
    `);
    expect(existsSync(temp), "the folder was listed").toBe(false);
    expect(result.record).toEqual({ new: 1 });
  });

  test("one two looks miss, each in a gap of its own, is read when the folder lists it", () => {
    const path = join(folder(), "receipt.json");
    writeFileSync(path, '{"kept":1}');
    const result = read(path, `
      const fs = require("node:fs");
      const look = fs.lstatSync;
      let missed = 0;
      // The two looks alone ask this way; the reader's own check of the file is left as it is.
      fs.lstatSync = (at, ...rest) =>
        String(at) === path && rest[0]?.throwIfNoEntry === false && missed < 2 ? void missed++ : look(at, ...rest);
      process.on("exit", () => console.error("missed " + missed));
    `);
    expect(result.record).toEqual({ kept: 1 });
    expect(result.stderr, "the first look missed, and the listing was enough").toContain("missed 1");
  });

  test("a look that fails answers nothing: the reader reads the record, and waits for a temp nobody can look at", () => {
    const failing = (what: string) => `
      const fs = require("node:fs");
      const look = fs.lstatSync;
      let failed = 0;
      fs.lstatSync = (at, ...rest) => {
        if (String(at) !== ${JSON.stringify(what)} || failed++ > 0) return look(at, ...rest);
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      };
      process.on("exit", () => { if (failed === 0) throw new Error("nothing looked"); });
    `;
    const kept = join(folder(), "receipt.json");
    writeFileSync(kept, '{"kept":1}');
    expect(read(kept, failing(kept)).record).toEqual({ kept: 1 });
    const path = join(folder(), "receipt.json");
    const temp = stoppedWriter(path, "half");
    const long = new Date(Date.now() - 120_000);
    utimesSync(temp, long, long);
    expect(read(path, failing(temp)).sleeps).toEqual(AS_A_SWAP);
  });

  test("a folder that cannot be listed answers nothing: the record is waited for", () => {
    const path = join(folder(), "violation.json");
    const result = read(path, `
      const fs = require("node:fs");
      const list = fs.readdirSync;
      fs.readdirSync = (at, ...rest) => {
        if (String(at) !== ${JSON.stringify(dirname(path))}) return list(at, ...rest);
        console.error("refused the listing");
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      };
    `);
    expect(result.stderr).toContain("refused the listing");
    expect(result.record).toBeNull();
    expect(result.sleeps).toEqual(AS_A_SWAP);
  });

  test("a temp a stopped writer left is waited for as a swap for a minute, then no more", () => {
    const path = join(folder(), "receipt.json");
    const temp = stoppedWriter(path, "half");
    const fresh = read(path);
    expect(fresh.record).toBeNull();
    expect(fresh.sleeps).toEqual(AS_A_SWAP);
    // A writer on Windows tries its rename for 10 seconds, so one half a minute old is still taken for one at work.
    const half = new Date(Date.now() - 30_000);
    utimesSync(temp, half, half);
    expect(read(path).sleeps).toEqual(AS_A_SWAP);
    // Another computer's clock may run ahead of this one: such a temp is a writer's.
    const ahead = new Date(Date.now() + 3_600_000);
    utimesSync(temp, ahead, ahead);
    expect(read(path).sleeps).toEqual(AS_A_SWAP);
    const before = new Date(Date.now() - 120_000);
    utimesSync(temp, before, before);
    const old = read(path);
    expect(old.record).toBeNull();
    expect(old.sleeps).toEqual([]);
  });

  test("one another process keeps replacing is never called missing at once", async () => {
    const dir = folder();
    const path = join(dir, "receipt.json");
    const stop = join(dir, "stop");
    const ready = join(dir, "ready");
    const swapped = join(dir, "swapped");
    const script = join(dir, "writer.ts");
    writeFileSync(path, "{}");
    writeFileSync(script, `
      // Windows has gaps of its own. Elsewhere a rename leaves none, so there the replace is taken in two steps:
      // the name goes, then the temp takes it.
      const fs = require("node:fs");
      const { renameSync, unlinkSync, existsSync, writeFileSync } = fs;
      if (process.platform !== "win32") fs.renameSync = (from, to) => { unlinkSync(to); renameSync(from, to); };
      const { writeFileAtomic } = await import(${JSON.stringify(LIB)});
      writeFileSync(${JSON.stringify(ready)}, "");
      let swaps = 0;
      while (!existsSync(${JSON.stringify(stop)})) {
        writeFileAtomic(${JSON.stringify(path)}, JSON.stringify({ swap: ++swaps }));
        const next = performance.now() + 0.5;
        while (performance.now() < next) { /* the record is there */ }
      }
      writeFileSync(${JSON.stringify(swapped)}, String(swaps));
    `);
    const writer = Bun.spawn([process.execPath, script], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    // The reader's own wait can run out, on Windows above all, where a name can be gone for longer than its
    // 140 ms. What must never happen is an answer without that wait.
    let missingAtOnce = 0;
    let sleeps = 0;
    const sleep = Bun.sleepSync;
    Bun.sleepSync = (ms) => { sleeps++; sleep(ms); };
    let reads = 0;
    try {
      const deadline = Date.now() + NATIVE_STARTUP_TIMEOUT_MS;
      while (!existsSync(ready)) {
        if (writer.exitCode !== null || Date.now() >= deadline) throw new Error("the writer did not start");
        await Bun.sleep(5);
      }
      const end = Date.now() + 2_000;
      while (Date.now() < end) {
        reads++;
        sleeps = 0;
        if (readPlanApprovalRuntimeRecord(path, "record") === null && sleeps < AS_A_SWAP.length) missingAtOnce++;
        // Windows refuses to replace a file that is held open: leave the writer moments when it is not.
        const free = performance.now() + (reads % 10) / 20;
        while (performance.now() < free) { /* nothing open */ }
      }
    } finally {
      Bun.sleepSync = sleep;
      writeFileSync(stop, "");
      await writer.exited;
    }
    expect(writer.exitCode).toBe(0);
    expect(reads).toBeGreaterThan(100);
    expect(Number(readFileSync(swapped, "utf-8")), "the file was replaced while it was read").toBeGreaterThan(100);
    expect(missingAtOnce).toBe(0);
  });
});
