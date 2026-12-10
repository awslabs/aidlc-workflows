// covers: function:kiroUsageAtStop, function:writeRunReportSafely, function:kiroUsageAtPrompt, function:kiroUsageAtSessionStart, function:foldTrackedKiroSessions, subcommand:aidlc-run-report:generate, file:hooks/aidlc-kiro-adapter.ts
//
// t407-kiro-adapter-usage - both Kiro adapters fold the chat's per-turn credits
// into the usage ledger: at the turn's end (Stop, continue-workflow) and when
// the next message comes (the prompt seam: record-human-turn on Kiro IDE and
// Kiro CLI v3, verb-intercept on Kiro CLI's V2 engine), so late credits are
// caught up before the new turn. A chat Kiro stopped after its last Stop runs
// no hook again, so its last turn is caught up when the next chat starts and
// when the run report is written on demand. Kiro reads the adapter's stdout as hook
// output, so the fold prints nothing: stdout and the exit code match a run with
// usage tracking off, and a fold that fails is a `kiro-usage` drop, never an
// error. Kiro's home is the test's own HOME, and it is only read.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  cleanupTestProject,
  DEFAULT_RECORD_DIR,
  DEFAULT_SPACE,
  intentsDirOf,
  REPO_ROOT,
  seededAuditDir,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { hooksHealthDir } from "../../dist/kiro-ide/.kiro/tools/aidlc-lib.ts";
import { ledgerPath, loadLedger } from "../../dist/kiro-ide/.kiro/tools/aidlc-usage.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const FIXTURE = resolve(import.meta.dir, "..", "fixtures", "kiro-usage", "messages.jsonl");
const CLONE_ID = "testcloneusage1";
const SESSION = "kiro-session-407";
// Both fixture turns, turn-1 and turn-2.
const FIXTURE_CREDITS = 10.35;
// What the stubbed core hooks print, so the comparison of stdout has bytes to compare.
const CORE_SAYS = "core hook output";

type Harness = { name: string; tree: string; promptTarget: string };
const HARNESSES: Harness[] = [
  { name: "kiro-ide", tree: join(REPO_ROOT, "dist", "kiro-ide", ".kiro"), promptTarget: "record-human-turn" },
  { name: "kiro", tree: join(REPO_ROOT, "dist", "kiro", ".kiro"), promptTarget: "verb-intercept" },
];

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

function shardName(): string {
  const host = hostname().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "host";
  return `${host}-${CLONE_ID}.md`;
}

function printingStub(): string {
  return [
    "export async function run(_input: string): Promise<number> {",
    `  process.stdout.write(${JSON.stringify(`${CORE_SAYS}\n`)});`,
    "  return 0;",
    "}",
    "if (import.meta.main) process.exit(await run(await Bun.stdin.text()));",
  ].join("\n");
}

type Project = { dir: string; home: string };

/** A Kiro project with a running piece of work and the fixture chat record in Kiro's home. */
function project(h: Harness): Project {
  const dir = mkdtempSync(join(tmpdir(), `t407-${h.name}-`));
  created.push(dir);
  cpSync(h.tree, join(dir, ".kiro"), { recursive: true });
  const intents = intentsDirOf(dir, DEFAULT_SPACE);
  cpSync(join(h.tree, "tools", "data", "memory-seed"), join(dir, "aidlc", "spaces", DEFAULT_SPACE, "memory"), {
    recursive: true,
  });
  mkdirSync(seededRecordDir(dir), { recursive: true });
  writeFileSync(join(dir, "aidlc", "active-space"), `${DEFAULT_SPACE}\n`);
  writeFileSync(join(intents, "active-intent"), `${DEFAULT_RECORD_DIR}\n`);
  writeFileSync(
    join(intents, "intents.json"),
    `${JSON.stringify([{ uuid: "00000000-0000-7000-8000-000000000001", slug: DEFAULT_RECORD_DIR.replace(/-[0-9a-f]+$/, ""), status: "in-flight" }], null, 2)}\n`,
  );
  writeFileSync(seededStateFile(dir), readFileSync(join(REPO_ROOT, "tests", "fixtures", "state-brownfield-feature.md"), "utf-8"));
  writeFileSync(join(dir, "aidlc", ".aidlc-clone-id"), `${CLONE_ID}\n`);
  mkdirSync(seededAuditDir(dir), { recursive: true });
  writeFileSync(join(seededAuditDir(dir), shardName()), "# AI-DLC Audit Log\n");
  // The adapter's own forward is not what this test is about; the stubs keep
  // its output fixed.
  for (const file of ["aidlc-continue-workflow.ts", "aidlc-record-human-turn.ts"]) {
    writeFileSync(join(dir, ".kiro", "hooks", file), printingStub());
  }
  const home = join(dir, "home");
  const chat = join(home, ".kiro", "sessions", "workspace-placeholder", SESSION);
  mkdirSync(chat, { recursive: true });
  cpSync(FIXTURE, join(chat, "messages.jsonl"));
  return { dir, home };
}

function card(
  p: Project,
  target: string,
  payload: Record<string, unknown>,
  extraEnv: Record<string, string> = {},
): { stdout: string; code: number } {
  const env: Record<string, string | undefined> = {
    ...process.env,
    AIDLC_UNATTENDED: undefined,
    AIDLC_DISABLE_USAGE_TRACKING: undefined,
    AIDLC_COMPILED_EXECUTABLE: "",
    AIDLC_PROJECT_DIR: p.dir,
    CLAUDE_PROJECT_DIR: p.dir,
    KIRO_SESSION_ID: undefined,
    HOME: p.home,
    USERPROFILE: p.home,
    ...extraEnv,
  };
  delete env.USER_PROMPT;
  const r = spawnSync("bun", [join(p.dir, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), target], {
    cwd: p.dir,
    input: JSON.stringify({ cwd: p.dir, ...payload }),
    encoding: "utf-8",
    env: env as NodeJS.ProcessEnv,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { stdout: r.stdout ?? "", code: r.status ?? -1 };
}

const stop = (p: Project, env: Record<string, string> = {}, session: string | null = SESSION) =>
  card(p, "continue-workflow", { hook_event_name: "Stop", ...(session === null ? {} : { session_id: session }) }, env);

const prompt = (h: Harness, p: Project, env: Record<string, string> = {}, session = SESSION) =>
  card(p, h.promptTarget, { hook_event_name: "UserPromptSubmit", session_id: session, prompt: "carry on" }, env);

const sessionStart = (p: Project, session: string, env: Record<string, string> = {}) =>
  card(p, "session-start", { hook_event_name: "agentSpawn", session_id: session }, env);

// What the run report says the run cost.
function reportCost(p: Project): string {
  return /Cost: [^\n]*/.exec(readFileSync(join(seededRecordDir(p.dir), "run-report.md"), "utf-8"))?.[0] ?? "";
}

// The fixture chat with turn 2 still open at Stop, then its usage_summary and
// turn_end written after: the chat Kiro stopped mid-turn.
function chatStoppedAfterStop(p: Project): void {
  const chat = join(p.home, ".kiro", "sessions", "workspace-placeholder", SESSION, "messages.jsonl");
  const rows = readFileSync(FIXTURE, "utf-8").split("\n");
  const late = rows.findIndex((r) => r.includes('"usage_summary"') && r.includes('"turn-2"'));
  writeFileSync(chat, `${rows.slice(0, late).join("\n")}\n`);
  expect(stop(p).code).toBe(0);
  expect(ledgerCredits(p.dir)).toBeCloseTo(6.04, 10);
  writeFileSync(chat, readFileSync(FIXTURE, "utf-8"));
  // Kiro stopped the chat long enough ago that no live chat is writing it.
  const longAgo = (Date.now() - 60 * 60_000) / 1000;
  utimesSync(chat, longAgo, longAgo);
}

// Another whole turn of the stopped chat, as turn 2 with its ids renamed
// (4.31 credits), written long enough ago to be quiet.
function anotherStoppedTurn(p: Project, n: number): void {
  const chat = join(p.home, ".kiro", "sessions", "workspace-placeholder", SESSION, "messages.jsonl");
  const rows = readFileSync(FIXTURE, "utf-8").split("\n").filter(Boolean);
  const from = rows.findIndex((r) => r.includes('"turn_start"') && r.includes('"turn-2"'));
  const turn = rows.slice(from).map((r) => r.replaceAll("turn-2", `turn-${n}`).replaceAll("exec-2", `exec-${n}`).replaceAll("sub-2", `sub-${n}`));
  writeFileSync(chat, `${readFileSync(chat, "utf-8")}${turn.join("\n")}\n`);
  const longAgo = (Date.now() - 60 * 60_000) / 1000;
  utimesSync(chat, longAgo, longAgo);
}

function engineTool(p: Project, [tool, ...args]: string[], env: Record<string, string> = {}): { stdout: string; code: number } {
  const r = spawnSync("bun", [join(p.dir, ".kiro", "tools", tool), ...args], {
    cwd: p.dir,
    encoding: "utf-8",
    env: { ...process.env, AIDLC_DISABLE_USAGE_TRACKING: undefined, AIDLC_PROJECT_DIR: p.dir, CLAUDE_PROJECT_DIR: p.dir, HOME: p.home, USERPROFILE: p.home, ...env } as NodeJS.ProcessEnv,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { stdout: r.stdout ?? "", code: r.status ?? -1 };
}

function ledgerCredits(dir: string): number | null {
  if (!existsSync(ledgerPath(dir))) return null;
  return loadLedger(dir).totals.credits ?? 0;
}

// Every file under Kiro's home with its size and change time: the fold only reads there.
function homeSnapshot(home: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const path = join(d, name);
      const s = statSync(path);
      if (s.isDirectory()) walk(path);
      else out.push(`${relative(home, path)} ${s.size} ${s.mtimeMs}`);
    }
  };
  walk(join(home, ".kiro"));
  return out;
}

function kiroUsageDrops(dir: string): string {
  const path = join(hooksHealthDir(dir), "kiro-usage.drops");
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

for (const h of HARNESSES) {
  describe(`t407 - the ${h.name} adapter records Kiro's per-turn credits`, () => {
    test("Stop folds the turn's credits and writes the usage share; stdout and exit code are unchanged", () => {
      const off = project(h);
      const offRun = stop(off, { AIDLC_DISABLE_USAGE_TRACKING: "1" });
      expect(offRun.code).toBe(0);
      expect(ledgerCredits(off.dir)).toBeNull();
      expect(existsSync(join(seededRecordDir(off.dir), "usage"))).toBe(false);

      const on = project(h);
      const homeBefore = homeSnapshot(on.home);
      const onRun = stop(on);
      expect(onRun.code).toBe(0);
      expect(onRun.stdout).toBe(offRun.stdout);
      expect(ledgerCredits(on.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(existsSync(join(seededRecordDir(on.dir), "usage", `${CLONE_ID}.json`))).toBe(true);
      expect(homeSnapshot(on.home)).toEqual(homeBefore);
      expect(kiroUsageDrops(on.dir)).toBe("");
    });

    test("the next message folds credits that came after the turn's end; stdout is unchanged", () => {
      const off = project(h);
      const offRun = prompt(h, off, { AIDLC_DISABLE_USAGE_TRACKING: "1" });
      expect(offRun.code).toBe(0);
      expect(ledgerCredits(off.dir)).toBeNull();

      const on = project(h);
      const onRun = prompt(h, on);
      expect(onRun.code).toBe(0);
      expect(onRun.stdout).toBe(offRun.stdout);
      expect(ledgerCredits(on.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(existsSync(join(seededRecordDir(on.dir), "usage", `${CLONE_ID}.json`))).toBe(true);
    });

    test("Stop writes the run report with the turn's credits, and without them when tracking is off", () => {
      const on = project(h);
      expect(stop(on).code).toBe(0);
      const report = readFileSync(join(seededRecordDir(on.dir), "run-report.md"), "utf-8");
      // The summed turns may round either side of the fixture's exact total.
      expect(report).toMatch(/Cost: 10\.[34] credits/);
      expect(report).not.toContain(on.dir);
      // This clone's own report, the one committed, holds its share alone.
      const mine = readFileSync(join(seededRecordDir(on.dir), "run-report", `${CLONE_ID}.md`), "utf-8");
      expect(mine).toMatch(/Cost: 10\.[34] credits/);
      expect(mine).toContain("this host's share");
      // Kiro wrote v3 chat records, so this is Kiro even through the Kiro CLI (V2) install.
      expect(report).toContain("Harness: Kiro ·");
      expect(report).not.toContain("Kiro CLI V2");

      const off = project(h);
      expect(stop(off, { AIDLC_DISABLE_USAGE_TRACKING: "1" }).code).toBe(0);
      expect(readFileSync(join(seededRecordDir(off.dir), "run-report.md"), "utf-8")).toContain("Cost: no usage recorded");
    });

    test("a turn's credits Kiro writes after Stop reach the run report at the next message; stdout is unchanged", () => {
      const p = project(h);
      const chat = join(p.home, ".kiro", "sessions", "workspace-placeholder", SESSION, "messages.jsonl");
      const rows = readFileSync(FIXTURE, "utf-8").split("\n");
      // Turn 2's usage_summary and turn_end are not written yet when Stop runs.
      const late = rows.findIndex((r) => r.includes('"usage_summary"') && r.includes('"turn-2"'));
      writeFileSync(chat, `${rows.slice(0, late).join("\n")}\n`);
      expect(stop(p).code).toBe(0);
      const report = () => readFileSync(join(seededRecordDir(p.dir), "run-report.md"), "utf-8");
      const mine = () => readFileSync(join(seededRecordDir(p.dir), "run-report", `${CLONE_ID}.md`), "utf-8");
      expect(report()).toContain("Cost: 6.0 credits");

      writeFileSync(chat, readFileSync(FIXTURE, "utf-8"));
      const off = project(h);
      const offRun = prompt(h, off, { AIDLC_DISABLE_USAGE_TRACKING: "1" });
      const r = prompt(h, p);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(offRun.stdout);
      expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(report()).toMatch(/Cost: 10\.[34] credits/);
      expect(mine()).toMatch(/Cost: 10\.[34] credits/);
    });

    test("a chat with no credit record still leaves a share naming the harness that ran", () => {
      const p = project(h);
      rmSync(join(p.home, ".kiro", "sessions"), { recursive: true, force: true });
      const r = stop(p);
      expect(r.code).toBe(0);
      const share = JSON.parse(readFileSync(join(seededRecordDir(p.dir), "usage", `${CLONE_ID}.json`), "utf-8"));
      const label = h.name === "kiro" ? "Kiro CLI (V2)" : "Kiro";
      expect(share.harnesses).toEqual([label]);
      expect(share.usage.totals.credits).toBe(0);
      const report = readFileSync(join(seededRecordDir(p.dir), "run-report.md"), "utf-8");
      expect(report).toContain(`Harness: ${label} ·`);
      expect(report.includes("No credit data for Kiro CLI V2 sessions.")).toBe(h.name === "kiro");
    });

    test("a chat Kiro stopped after its last Stop is caught up when the next chat starts, once; stdout is unchanged", () => {
      const off = project(h);
      writeFileSync(join(off.dir, ".kiro", "hooks", "aidlc-session-start.ts"), printingStub());
      const offRun = sessionStart(off, "kiro-session-407-next", { AIDLC_DISABLE_USAGE_TRACKING: "1" });
      expect(offRun.code).toBe(0);

      const p = project(h);
      writeFileSync(join(p.dir, ".kiro", "hooks", "aidlc-session-start.ts"), printingStub());
      chatStoppedAfterStop(p);
      expect(reportCost(p)).toBe("Cost: 6.0 credits");
      const homeBefore = homeSnapshot(p.home);
      const r = sessionStart(p, "kiro-session-407-next");
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(offRun.stdout);
      expect(r.stdout).toContain(CORE_SAYS);
      expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(reportCost(p)).toMatch(/Cost: 10\.[34] credits/);
      const share = JSON.parse(readFileSync(join(seededRecordDir(p.dir), "usage", `${CLONE_ID}.json`), "utf-8"));
      expect(share.usage.totals.credits).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(homeSnapshot(p.home)).toEqual(homeBefore);
      expect(sessionStart(p, "kiro-session-407-later").code).toBe(0);
      expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(kiroUsageDrops(p.dir)).toBe("");
    });

    test("the next chat's start with usage tracking off catches nothing up", () => {
      const p = project(h);
      writeFileSync(join(p.dir, ".kiro", "hooks", "aidlc-session-start.ts"), printingStub());
      chatStoppedAfterStop(p);
      const ledger = readFileSync(ledgerPath(p.dir), "utf-8");
      expect(sessionStart(p, "kiro-session-407-next", { AIDLC_DISABLE_USAGE_TRACKING: "1" }).code).toBe(0);
      expect(readFileSync(ledgerPath(p.dir), "utf-8")).toBe(ledger);
    });

    test("a chat written to just now is left to its own hooks at another chat's start and by the on-demand report", () => {
      const p = project(h);
      writeFileSync(join(p.dir, ".kiro", "hooks", "aidlc-session-start.ts"), printingStub());
      chatStoppedAfterStop(p);
      const chat = join(p.home, ".kiro", "sessions", "workspace-placeholder", SESSION, "messages.jsonl");
      const now = Date.now() / 1000;
      utimesSync(chat, now, now);
      expect(sessionStart(p, "kiro-session-407-next").code).toBe(0);
      expect(engineTool(p, ["aidlc-run-report.ts", "generate", "--project-dir", p.dir]).code).toBe(0);
      expect(ledgerCredits(p.dir)).toBeCloseTo(6.04, 10);
      // Its own next message folds it.
      expect(prompt(h, p).code).toBe(0);
      expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
    });

    test("the run report written on demand includes the last turn of a chat Kiro stopped", () => {
      const p = project(h);
      chatStoppedAfterStop(p);
      const r = engineTool(p, ["aidlc-run-report.ts", "generate", "--project-dir", p.dir]);
      expect(r.code).toBe(0);
      expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(reportCost(p)).toMatch(/Cost: 10\.[34] credits/);
      expect(engineTool(p, ["aidlc-run-report.ts", "generate", "--project-dir", p.dir]).code).toBe(0);
      expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);

      const viaCommand = project(h);
      chatStoppedAfterStop(viaCommand);
      const said = engineTool(viaCommand, ["aidlc-utility.ts", "run-report"]);
      expect(said.code).toBe(0);
      expect(said.stdout).toContain("Run report:");
      expect(ledgerCredits(viaCommand.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
      expect(reportCost(viaCommand)).toMatch(/Cost: 10\.[34] credits/);
    });

    if (h.name === "kiro-ide") {
      test("a chat's prompts catch the stopped chats up at its first prompt only", () => {
        const p = project(h);
        writeFileSync(join(p.dir, ".kiro", "hooks", "aidlc-session-start.ts"), printingStub());
        chatStoppedAfterStop(p);
        // Kiro IDE 1.1.14 runs no SessionStart: the chat's first prompt starts it.
        expect(prompt(h, p, {}, "kiro-session-407-first").code).toBe(0);
        expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
        anotherStoppedTurn(p, 3);
        expect(prompt(h, p, {}, "kiro-session-407-first").code).toBe(0);
        expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS, 10);
        // Another chat's first prompt does catch it up.
        expect(prompt(h, p, {}, "kiro-session-407-second").code).toBe(0);
        expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS + 4.31, 10);
        // Back in the first chat, which Kiro already started, nothing runs again.
        anotherStoppedTurn(p, 4);
        expect(prompt(h, p, {}, "kiro-session-407-first").code).toBe(0);
        expect(ledgerCredits(p.dir)).toBeCloseTo(FIXTURE_CREDITS + 4.31, 10);
      });
    }

    test("a Stop with no session id folds nothing", () => {
      const p = project(h);
      const r = stop(p, {}, null);
      expect(r.code).toBe(0);
      expect(ledgerCredits(p.dir)).toBeNull();
    });

    test("a fold that fails is a kiro-usage drop; stdout and exit code are unchanged", () => {
      const off = project(h);
      const offRun = stop(off, { AIDLC_DISABLE_USAGE_TRACKING: "1" });

      const p = project(h);
      mkdirSync(ledgerPath(p.dir), { recursive: true });
      const r = stop(p);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(offRun.stdout);
      expect(kiroUsageDrops(p.dir)).not.toBe("");
    });
  });
}
