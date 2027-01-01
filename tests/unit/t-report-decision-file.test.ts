// covers: subcommand:aidlc-orchestrate:report, function:parseDecisionFile, function:decisionFileFor
//
// t-report-decision-file (#4807): a report's decision rides a file the agent
// writes in the request-text folder when no shell on the way could keep it
// whole (cmd.exe replaces a %NAME% or !NAME! pair even inside quotes and ends a
// command at a line break). The file's arguments count as typed; a flag both on
// the line and in the file is refused; the file is read as every request file
// is and spent only once the decision is recorded; and on Windows the state
// tool's step for a refused direct call names such a file, which cmd.exe runs.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { cleanupTestProject, createTestProject, FIXTURES_DIR, seededAuditShard, seededStateFile, seedStateFile } from "../harness/fixtures.ts";
import { DECISION_FILE_USAGE, parseDecisionFile } from "../../dist/claude/.claude/tools/aidlc-decision-file.ts";
import { REQUEST_TEXT_DIR } from "../../dist/claude/.claude/tools/aidlc-runtime-paths.ts";
import { readRequestFileResult } from "../../dist/claude/.claude/tools/aidlc-log.ts";
import { readRegularFileNoFollowOrThrow, recordFileTargetOrThrow } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(import.meta.dir, "..", "..");
const DIST = join(REPO_ROOT, "dist", "claude");
const ORCHESTRATE = join(DIST, ".claude", "tools", "aidlc-orchestrate.ts");
const STATE = join(DIST, ".claude", "tools", "aidlc-state.ts");
const DECISION = `${REQUEST_TEXT_DIR}/decision.json`;
// The text no shell carries whole: a cmd.exe pair of each kind and a line break.
const REASON = "costs %PATH% and !TEMP!\nsecond line";

const projects: string[] = [];
afterAll(() => {
  for (const project of projects) cleanupTestProject(project);
});

function env(project: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, CLAUDE_PROJECT_DIR: project, AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" };
  delete out.AIDLC_STATE_TRANSITION_OWNER;
  delete out.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS;
  return out;
}

// `message` is the directive's (`message`, or the state tool's `error`), where
// the output is one: the text as printed, not its JSON spelling.
function run(project: string, tool: string, args: string[]): { status: number | null; out: string; message: string } {
  const r = spawnSync(process.execPath, [tool, ...args, "--project-dir", project], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: env(project),
  });
  // The orchestrator answers on stdout; the state tool's refusal goes to stderr.
  let message = `${r.stdout}${r.stderr}`;
  for (const stream of [r.stdout, r.stderr]) {
    try {
      const parsed = JSON.parse(stream.trim()) as { message?: unknown; error?: unknown };
      const said = parsed.message ?? parsed.error;
      if (typeof said === "string") {
        message = said;
        break;
      }
    } catch {
      // Not a directive on this stream.
    }
  }
  return { status: r.status, out: `${r.stdout}${r.stderr}`, message };
}

// A project with Feasibility at its approval gate.
function projectAtTheGate(): string {
  const project = createTestProject();
  projects.push(project);
  seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
  const opened = run(project, ORCHESTRATE, ["report", "--stage", "feasibility", "--result", "awaiting-approval"]);
  expect(opened.status, opened.out).toBe(0);
  expect(readFileSync(seededStateFile(project), "utf-8")).toContain("- [?] feasibility");
  return project;
}

function writeDecision(project: string, content: string, file = DECISION): void {
  const path = join(project, ...file.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf-8");
}

describe("t-report-decision-file (#4807) a report's decision rides a file when no shell can carry it", () => {
  test("the file's arguments are read as typed, and its shape is refused for what it is", () => {
    expect(parseDecisionFile(JSON.stringify({ args: ["--reason", REASON, "--override-blocking-sensors", "--message", "7"] })))
      .toEqual(["--reason", REASON, "--override-blocking-sensors", "--message", "7"]);
    expect(parseDecisionFile("not json")).toContain("is not JSON");
    expect(parseDecisionFile("[]")).toContain('has no "args" list');
    expect(parseDecisionFile('{"args": []}')).toContain('has no "args" list');
    expect(parseDecisionFile('{"args": ["--stage", "x"]}')).toContain('item 1 is "--stage", where one of the decision flags goes');
    expect(parseDecisionFile('{"args": ["--reason", 7]}')).toContain("--reason has no value after it");
    expect(parseDecisionFile('{"args": ["--reason"]}')).toContain("--reason has no value after it");
    expect(parseDecisionFile('{"args": ["--reason", "a\\u0007b"]}')).toContain("holds a control character");
    expect(parseDecisionFile('{"args": [7]}')).toContain("item 1 is not text (number)");
    expect(DECISION_FILE_USAGE).toContain(`${REQUEST_TEXT_DIR}/decision.json`);
  });

  test("a rejection's reason reaches the record whole through the file, which is spent once the decision is recorded", () => {
    const project = projectAtTheGate();
    writeDecision(project, JSON.stringify({ args: ["--reason", REASON] }));
    const rejected = run(project, ORCHESTRATE, [
      "report", "--stage", "feasibility", "--result", "rejected", "--user-input", "Request Changes", "--decision-args-file", DECISION,
    ]);
    expect(rejected.status, rejected.out).toBe(0);
    expect(rejected.message).toBe('Recorded rejected for "feasibility".');
    expect(readFileSync(seededStateFile(project), "utf-8")).toContain("- [R] feasibility");
    const shard = readFileSync(seededAuditShard(project), "utf-8");
    expect(shard).toContain("costs %PATH% and !TEMP!");
    expect(shard).toContain("second line");
    expect(existsSync(join(project, ...DECISION.split("/")))).toBe(false);
    // The same decision typed on the line records the same.
    const typed = projectAtTheGate();
    const inline = run(typed, ORCHESTRATE, [
      "report", "--stage", "feasibility", "--result", "rejected", "--user-input", "Request Changes", "--reason", REASON,
    ]);
    expect(inline.status, inline.out).toBe(0);
    const rejectedRow = (text: string): string => text.split(/\n---\n/).find((block) => block.includes("GATE_REJECTED")) ?? "";
    const withoutTime = (block: string): string => block.replace(/^.*(Timestamp|timestamp|Session|Message Id).*$/gm, "");
    expect(withoutTime(rejectedRow(shard))).toBe(withoutTime(rejectedRow(readFileSync(seededAuditShard(typed), "utf-8"))));
  });

  test("a refusal names the problem, records nothing, and leaves the file for the corrected re-run", () => {
    const project = projectAtTheGate();
    const report = (...args: string[]) => run(project, ORCHESTRATE, ["report", "--stage", "feasibility", "--result", "rejected", ...args]);
    expect(report("--decision-args-file").message).toBe(DECISION_FILE_USAGE);
    expect(report("--decision-args-file", "decision.json").message).toBe(DECISION_FILE_USAGE);
    expect(report("--decision-args-file", `${REQUEST_TEXT_DIR}/missing.json`).message)
      .toContain(`AI-DLC could not read the decision file ${REQUEST_TEXT_DIR}/missing.json. Write it again`);
    writeDecision(project, JSON.stringify({ args: ["--stage", "feasibility"] }));
    expect(report("--decision-args-file", DECISION).message).toContain('item 1 is "--stage", where one of the decision flags goes');
    writeDecision(project, JSON.stringify({ args: ["--reason", "once"] }));
    expect(report("--reason", "twice", "--decision-args-file", DECISION).message)
      .toBe("Pass --reason either on the line or in the decision file, not both.");
    expect(report("--decision-args-file", DECISION, "--decision-args-file", DECISION).message).toBe("Pass --decision-args-file once.");
    // Refused before any transition: the gate is still open and the file still there.
    expect(readFileSync(seededStateFile(project), "utf-8")).toContain("- [?] feasibility");
    expect(existsSync(join(project, ...DECISION.split("/")))).toBe(true);
  });

  test.skipIf(process.platform !== "win32")("on Windows the state tool's step for a refused reject names a decision file, and cmd.exe runs it as printed", () => {
    const project = projectAtTheGate();
    const refused = run(project, STATE, ["reject", "feasibility", "--feedback", "costs %PATH%"]);
    expect(refused.status).toBe(1);
    // The step as printed: the refusal is a JSON directive, whose spelling of
    // the step would carry escaped quotes into the shell.
    const step = /run `([^`]*--decision-args-file[^`]*)` first/.exec(refused.message)?.[1];
    expect(step, refused.out).toBeDefined();
    expect(step, "the step as printed, not as JSON spells it").not.toContain('\\"');
    const file = /--decision-args-file (\S+\.json)/.exec(step as string)?.[1] as string;
    expect(JSON.parse(readFileSync(join(project, file), "utf-8"))).toEqual({ args: ["--reason", "costs %PATH%"] });
    // cmd.exe reads the step as printed, from the project, against the tree the
    // project has installed (as t242's "runs as printed" case does). The line
    // goes to cmd.exe as a command file, the way a pasted line reaches its
    // parser: Bun rebuilds a Windows child's command line from the argument
    // array and escapes the step's quotes on the way (windowsVerbatimArguments
    // notwithstanding), so handed as an argument the quoted choice and path
    // arrive split and quoted. The pair stays a pair, because it never reaches
    // the command line at all.
    cpSync(join(DIST, ".claude"), join(project, ".claude"), { recursive: true });
    const asCmd = (name: string, line: string): SpawnSyncReturns<string> => {
      writeFileSync(join(project, name), `@echo off\r\n${line}\r\n`, "utf-8");
      return spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", name], {
        cwd: project,
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: env(project),
      });
    };
    const ran = asCmd("run-step.cmd", step as string);
    // The engine answers with a JSON directive; its message is what it said.
    let answer = "";
    try {
      answer = String((JSON.parse(ran.stdout.trim()) as { message?: unknown }).message ?? "");
    } catch {
      answer = ran.stdout;
    }
    let said = `${step}\n${ran.stdout}${ran.stderr}`;
    if (answer !== 'Recorded rejected for "feasibility".') {
      // What a Windows failure needs to say: how the arguments reached a
      // process started the same way, and what the reader says of the file
      // from here.
      const probePath = join(project, "probe-args.ts");
      writeFileSync(probePath, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf-8");
      const line = step as string;
      const tail = line.slice(line.indexOf(" report "));
      const probe = asCmd("probe.cmd", `"${process.execPath}" "${probePath}"${tail}`);
      const target = join(project, ...file.split("/"));
      const attempt = (label: string, run: () => unknown): string => {
        try {
          return `${label}: ${JSON.stringify(run())}`;
        } catch (e) {
          return `${label} threw: ${e instanceof Error ? e.message : String(e)}`;
        }
      };
      said += [
        "",
        `argv as received: ${probe.stdout.trim()} ${probe.stderr.trim()}`,
        attempt("lstat", () => { const s = lstatSync(target); return { size: s.size, nlink: s.nlink, isFile: s.isFile() }; }),
        attempt("realpath(project)", () => realpathSync(project)),
        attempt("recordFileTargetOrThrow", () => recordFileTargetOrThrow(project, file)),
        attempt("readRegularFileNoFollowOrThrow", () => readRegularFileNoFollowOrThrow(target, "probe", 131072).length),
        attempt("readRequestFileResult", () => { const r = readRequestFileResult(project, file); return "refusal" in r ? r.refusal : r.text.length; }),
      ].join("\n");
    }
    expect(ran.status, said).toBe(0);
    expect(answer, said).toBe('Recorded rejected for "feasibility".');
    expect(readFileSync(seededStateFile(project), "utf-8"), said).toContain("- [R] feasibility");
    expect(readFileSync(seededAuditShard(project), "utf-8")).toContain("costs %PATH%");
    expect(existsSync(join(project, file)), said).toBe(false);
  });
});
