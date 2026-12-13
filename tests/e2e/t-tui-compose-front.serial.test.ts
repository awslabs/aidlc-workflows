// covers: file:skills/aidlc/SKILL.md, file:agents/aidlc-composer-agent.md
//
// t-tui-compose-front.serial.test.ts - the P2 front-composer journey through a
// REAL claude TUI (the render half of what t192 proves on the SDK): drive
// `/aidlc compose "<task>"` on a fresh workspace, answer the rendered
// approve/edit/reject gate by keystroke (Enter = the leading option, which the
// SKILL.md composer block pins to Approve), and TERMINATE on the created state
// landing on disk.
//
// What it proves on the SHIPPED tree that the SDK path cannot see: the compose
// gate RENDERS as a real AskUserQuestion menu a human answers, and answering
// it drives the same-turn creation - one /aidlc invocation, keystrokes only.
//
// Disk assertions (the same P2 contract t192 pins):
//   - nothing is created before the person answers: when the Approve option
//     first paints, no work record exists (the run fails if it never paints),
//   - no scope file is written: the scope library keeps its stock files and
//     grid keys (a composed plan belongs to this piece of work),
//   - the created aidlc-state.md runs a stock scope with a
//     `Plan: <name>` line (the name the gate showed).
//
// SPENDS Claude credits - gated behind AIDLC_TUI_LIVE=1 with skip-reasons;
// The selected native TUI backend supplies the terminal on each supported OS.

import { liveCaseTimeoutMs, LIVE_LONG_OPERATION_TIMEOUT_MS, remainingOperationTimeoutMs, remainingCleanupTimeoutMs, fileCleanupReserveMs, NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateFilePathFor } from "../harness/sdk-drive.ts";
import {
  cleanupTuiProjectAfterKill,
  setupTuiProject,
} from "../harness/tui-fixtures.ts";
import { resolveTuiRuntime, tuiUnavailableReason } from "../harness/tui-runtime.ts";

function completedStartupProbe<T extends { error?: Error }>(result: T): T {
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw result.error;
  return result;
}

const DRIVER = join(import.meta.dir, "..", "harness", "tui-drive.ts");
const { bin: DRIVE_BIN, prefix: DRIVE_PREFIX } = resolveTuiRuntime(DRIVER);

const TIMEOUT_S = Number(process.env.AIDLC_TEST_TIMEOUT);
const TEST_TIMEOUT_MS = Number.isSafeInteger(TIMEOUT_S) && TIMEOUT_S > 0
  ? TIMEOUT_S * 1000
  : liveCaseTimeoutMs(LIVE_LONG_OPERATION_TIMEOUT_MS);
let caseDeadlineMs: number;
beforeEach(() => { caseDeadlineMs = Date.now() + TEST_TIMEOUT_MS; });
function remainingWorkMs(): number {
  return remainingOperationTimeoutMs(TEST_TIMEOUT_MS, {
    deadlineMs: caseDeadlineMs,
    reserveMs: fileCleanupReserveMs(TEST_TIMEOUT_MS),
    phase: "E2E live work",
  })!;
}
function remainingCleanupMs(): number {
  return remainingCleanupTimeoutMs(NATIVE_TERMINAL_CLEANUP_TIMEOUT_MS, {
    deadlineMs: caseDeadlineMs,
    phase: "E2E terminal cleanup",
  });
}



const TASK =
  "build a new small text-message service, with no app or web pages, that warns the fruit growers in our valley of frost each evening; we are a team of three. First research whether growers would pay for it and check that the weather data we need exists at a price we can pay, then build it with tests, deploy it, add monitoring and an on-call runbook, load-test it so every warning goes out within five minutes, and plan how we tune it from the first month of real use";

const STOCK_SCOPES = new Set([
  "bugfix", "enterprise", "feature", "infra", "mvp", "poc", "refactor",
  "security-patch", "classic", "workshop", "express",
]);

function drive(args: string[]): { rc: number; stdout: string } {
  const res = spawnSync(DRIVE_BIN, [...DRIVE_PREFIX, ...args], { timeout: args[0] === "kill" ? remainingCleanupMs() : remainingWorkMs(), encoding: "utf-8" });
  return { rc: res.status ?? -1, stdout: res.stdout ?? "" };
}
function waitFor(session: string, pattern: string, timeoutMs: number, stableMs: number): boolean {
  return (
    drive([
      "wait", "--session", session, "--pattern", pattern,
      "--timeout-ms", String(timeoutMs), "--stable-ms", String(stableMs),
    ]).rc === 0
  );
}

function skipReason(): string | null {
  if (process.env.AIDLC_TUI_LIVE !== "1") {
    return "set AIDLC_TUI_LIVE=1 to run the live compose TUI journey (uses Claude credits)";
  }
  const runtimeReason = tuiUnavailableReason();
  if (runtimeReason) return runtimeReason;
  if (completedStartupProbe(spawnSync("claude", ["--version"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" })).status !== 0) {
    return "claude CLI not found";
  }
  return null;
}
const SKIP_REASON = skipReason();

describe("t-tui compose front journey (live claude TUI)", () => {
  test.skipIf(SKIP_REASON !== null)(
    `/aidlc compose renders the gate; answering creates the composed scope${SKIP_REASON ? ` - SKIP: ${SKIP_REASON}` : ""}`,
    async () => {
      const session = `aidlc_tui_compose_${process.pid}`;
      const sandbox = setupTuiProject({ brownfieldStub: true, noAidlcDocs: true });
      try {
        expect(drive([
          "start", "--session", session, "--cwd", sandbox,
          "--width", "120", "--height", "45",
          "--", "claude", "--dangerously-skip-permissions",
        ]).rc).toBe(0);

        const startup = drive([
          "startup", "--session", session,
          "--ready-pattern", "\\[AIDLC\\].*ready", "--timeout-ms", String(remainingWorkMs()),
        ]);
        expect(startup.rc).toBe(0);
        expect(waitFor(session, "\\[AIDLC\\].*ready", remainingWorkMs(), 800)).toBe(true);

        drive([
          "send", "--session", session, "--keys",
          `/aidlc compose "${TASK}"`,
          "--literal", "--no-enter",
        ]);
        drive(["send", "--session", session, "--keys", "Enter", "--no-enter"]);

        // Answer every rendered gate with the leading (Recommended/Approve)
        // option; terminate the moment the created state carries ANY Scope field
        // (creation = the journey's last deterministic mutation). No per-gate
        // timeout - the disk terminator is the pass condition. While the
        // Approve option waits for its answer, no work record may exist yet.
        const gateRc = await new Promise<number>((resolve) => {
          const child = spawn(
            DRIVE_BIN,
            [
              ...DRIVE_PREFIX, "answer-gate",
              "--session", session,
              "--project-dir", sandbox,
              "--assert-file-absent-at-option", "Approve",
              "--assert-file-absent", "aidlc/spaces/default/intents/*/aidlc-state.md",
              "--until-state-field", "Scope=\\S+",
              "--overall-timeout-ms", String(remainingWorkMs()),
            ],
            { timeout: remainingWorkMs(), killSignal: "SIGKILL", stdio: "inherit" },
          );
          child.on("exit", (code) => resolve(code ?? -1));
          child.on("error", () => resolve(-1));
        });
        expect(gateRc).toBe(0);

        const scopesDir = join(sandbox, ".claude", "scopes");
        const scopeFiles = readdirSync(scopesDir).filter(
          (f) => f.startsWith("aidlc-") && f.endsWith(".md"),
        );
        expect(scopeFiles.length).toBe(STOCK_SCOPES.size);
        const grid = JSON.parse(
          readFileSync(join(sandbox, ".claude", "tools", "data", "scope-grid.json"), "utf-8"),
        ) as Record<string, unknown>;
        expect(Object.keys(grid).every((k) => STOCK_SCOPES.has(k))).toBe(true);

        const stateMd = readFileSync(stateFilePathFor(sandbox), "utf8");
        const scope = /^- \*\*Scope\*\*: (\S+)$/m.exec(stateMd)?.[1] ?? "";
        expect(STOCK_SCOPES.has(scope)).toBe(true);
        // The plan is named as the gate showed it, never after the scope it runs on.
        expect(stateMd).toMatch(/^- \*\*Plan\*\*: (?:[a-z0-9][a-z0-9-]*|tailored plan)$/m);
      } finally {
        cleanupTuiProjectAfterKill(
          sandbox,
          session,
          drive(["kill", "--session", session]),
        );
      }
    },
    TEST_TIMEOUT_MS,
  );
});
