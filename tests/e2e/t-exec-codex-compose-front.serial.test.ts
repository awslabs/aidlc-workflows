// covers: file:skills/aidlc/SKILL.md
//
// t-exec-codex-compose-front.serial.test.ts - the INTERACTIVE front-compose
// journey on Codex, expressed in the driver's native turn shape plus
// `codex exec resume --last`, which continues the SAME recorded session (same
// session id, same rollout file, full context), so a gate that ends turn 1 can
// be answered by a scripted turn 2.
//
//   beat 1:  codex exec `$aidlc compose "<task>"` - the conductor dispatches
//            the composer, renders the proposal, and ends the turn AT the
//            approve/edit/reject gate as numbered prose (`request_user_input`
//            returns {} in exec mode, so the SKILL.md numbered-prose arm
//            fires). NOTHING is written: no scope data, no state file, no
//            intent record. JOURNEY TOLERANCE: the live codex conductor
//            sometimes drops the leading verb when forwarding (the known
//            conductor-forwarding variance on this harness), landing on the
//            engine's cold-start compose OFFER instead ("reply with
//            compose..."); when that happens the journey answers "compose"
//            in the same session and expects the gate on the next turn.
//            Either way: gate before write, nothing on disk.
//   beat 2:  codex exec resume --last "Approve" - same session (asserted via
//            the JSON thread id), the conductor completes the creation arc:
//            the intent record, aidlc-state.md, WORKFLOW_STARTED audited, and
//            the created intent's scope resolving through the on-disk
//            registry. A composed plan writes no scope file: a CUSTOM plan runs
//            a stock scope with a `Plan: <name>` line (the name the gate showed), and
//            `.codex/scopes/` keeps its stock files.
//
// The task is the one the sibling compose-front journeys use (t192, t-tui,
// t-acp-kiro; t192 says how its words were chosen). Read as written, the
// stages its words settle keep every stock grid at least five stages away. The
// composer matches a stock scope when its plan is within two stages of that
// scope's grid at a compatible depth, so a match takes at least three of those
// stages read the other way, and a matched plan has no Plan line to assert.
//
// Under workspace-write codex carves the project-root `.codex/` out of the
// writable root (same read-only-by-design treatment as `.git/`). Approve does
// not write there; the grant below stays so a stray write would land and be
// caught by the stock-only assertion instead of failing as EPERM.
//
// `--last` filters recorded sessions by cwd, so beat 2 MUST run with the same
// cwd as beat 1 (both use the project dir).
//
// LIVE GATE: requires AIDLC_CODEX_EXEC_LIVE=1 + a codex >= 0.145.0 binary
// (AIDLC_CODEX_BIN or PATH). Bedrock uses the AWS default credential chain;
// AIDLC_CODEX_AWS_PROFILE selects a named profile when needed.

import { deterministicCaseTimeoutMs, liveCaseTimeoutMs, LIVE_LONG_OPERATION_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs, NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getField } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { codexBedrockConfig, codexHeadlessArgs, codexWindowsSandboxConfig } from "../harness/exec-drive.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { codexExecDiagnostic, codexExecTimeout, codexPersonTurn, recordCodexExec, withCodexFixture } from "../harness/codex-test-lifecycle.ts";
import { gateText, turnEvidence, type CodexTurn } from "../harness/codex-turn-evidence.ts";

function completedStartupProbe<T extends { error?: Error }>(result: T): T {
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw result.error;
  return result;
}

// The shipped stock scopes. A composed plan runs on one of these, so after
// Approve the registry must hold nothing else.
const STOCK_SCOPES = new Set([
  "bugfix",
  "enterprise",
  "feature",
  "infra",
  "mvp",
  "poc",
  "refactor",
  "security-patch",
  "classic",
  "workshop",
  "express",
]);

const TASK =
  "build a new small text-message service, with no app or web pages, that warns the fruit growers in our valley of frost each evening; we are a team of three. First research whether growers would pay for it and check that the weather data we need exists at a price we can pay, then build it with tests, deploy it, add monitoring and an on-call runbook, load-test it so every warning goes out within five minutes, and plan how we tune it from the first month of real use";

const CODEX_DIST = join(REPO_ROOT, "dist", "codex");
const CODEX_BIN = process.env.AIDLC_CODEX_BIN ?? "codex";

const TIMEOUT_S = Number(process.env.AIDLC_TEST_TIMEOUT);
// Up to three live turns back to back (the approve beat alone ran ~9 min in
// the spike; the offer-recovery arm adds one). All use one case deadline.
const TEST_TIMEOUT_MS = Number.isSafeInteger(TIMEOUT_S) && TIMEOUT_S > 0
  ? TIMEOUT_S * 1000
  : liveCaseTimeoutMs(LIVE_LONG_OPERATION_TIMEOUT_MS);

function codexVersionOk(): boolean {
  const r = completedStartupProbe(spawnSync(CODEX_BIN, ["--version"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" }));
  const m = (r.stdout ?? "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (r.status !== 0 || !m) return false;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  return maj > 0 || min >= 145;
}

function skipReason(): string | null {
  if (process.env.AIDLC_CODEX_EXEC_LIVE !== "1") {
    return "set AIDLC_CODEX_EXEC_LIVE=1 to run the live codex-exec journey (uses Bedrock)";
  }
  if (!codexVersionOk()) return `codex >= 0.145.0 not found (AIDLC_CODEX_BIN=${CODEX_BIN})`;
  if (!existsSync(CODEX_DIST)) return `distributable missing: ${CODEX_DIST}`;
  return null;
}
const SKIP_REASON = skipReason();

// Same scratch-install shape as t-exec-codex-status (dist/codex verbatim,
// git-initialized, Bedrock provider + project trust + hook trust pre-seed).
function setupCodexProject(): { proj: string; home: string; root: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-exec-")));
  const proj = join(root, "proj");
  const home = join(root, "codex-home");
  mkdirSync(home, { recursive: true });
  cpSync(join(CODEX_DIST, ".codex"), join(proj, ".codex"), { recursive: true });
  cpSync(join(CODEX_DIST, ".agents"), join(proj, ".agents"), { recursive: true });
  cpSync(join(CODEX_DIST, "AGENTS.md"), join(proj, "AGENTS.md"));
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "install"],
  ]) {
    const r = spawnSync("git", args, { timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS), cwd: proj, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  }
  const trust = spawnSync(
    "bun",
    [join(REPO_ROOT, "scripts", "package.ts"), "codex", "trust", "--project", proj],
    { timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS), encoding: "utf-8", cwd: REPO_ROOT },
  );
  if (trust.status !== 0) throw new Error(`trust emit failed: ${trust.stderr}`);
  writeFileSync(
    join(home, "config.toml"),
    [
      `model = "openai.gpt-5.5"`,
      `model_provider = "amazon-bedrock"`,
      `model_context_window = 1000000`,
      `model_reasoning_effort = "low"`,
      // Root setting: placing this after [shell_environment_policy] silently
      // makes it a shell-policy key instead of selecting the sandbox mode.
      `sandbox_mode = "workspace-write"`,
      ``,
      ...codexBedrockConfig(),
      ``,
      `[shell_environment_policy]`,
      `exclude = ["AWS_*", "AIDLC_BROKER_*", "ANTHROPIC_*", "KIRO_API_KEY", "CURSOR_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "ACTIONS_*"]`,
      ``,
      // Under workspace-write, codex carves the project-root `.codex/` out of
      // the writable workspace root (the same read-only-by-design treatment it
      // gives `.git/`), so a scope write there (`scope save`) is EPERM-denied.
      // An interactive session would escalate that denial to an approval; a
      // headless `codex exec` run cannot, so it must grant the path up front.
      // This is the codex-exec twin of the `.git` grant the shipped
      // dist/codex/.codex/config.toml documents for headless runs. Approve
      // writes nothing there, so with the grant a stray write would land and
      // fail the stock-only assertion rather than hide behind EPERM.
      // Path pinned by tmp/adaptive-workflows/spike-codex-resume/FINDINGS.md §5.
      `[sandbox_workspace_write]`,
      `writable_roots = ${JSON.stringify([join(proj, ".codex")])}`,
      ``,
      `[projects.${JSON.stringify(proj)}]`,
      `trust_level = "trusted"`,
      ``,
      trust.stdout,
      ...codexWindowsSandboxConfig(),
    ].join("\n"),
    "utf-8",
  );
  return { proj, home, root };
}

// One codex turn. `resume: true` continues the newest recorded session for
// this cwd (`codex exec resume --last "<prompt>"`) instead of starting fresh.
// JSONL preserves every root assistant message, not only the last stdout text.
// thread.started carries the deterministic same-session proof.
function codexTurn(
  proj: string,
  home: string,
  prompt: string,
  opts: { resume?: boolean } = {},
): CodexTurn {
  const argv = opts.resume ? ["exec", "resume", "--last", "--json", prompt] : ["exec", "--json", prompt];
  const commandArgs = codexHeadlessArgs(...argv);
  const turn = codexPersonTurn(proj, prompt);
  const r = spawnSync(CODEX_BIN, commandArgs, {
    cwd: proj,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CODEX_HOME: home },
    timeout: codexExecTimeout(TEST_TIMEOUT_MS),
  });
  const result = { rc: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", signal: r.signal, error: r.error?.message };
  recordCodexExec("compose-front", proj, [CODEX_BIN, ...commandArgs], result, turn);
  return { ...result, ...(result.rc === 0 ? turnEvidence(result.stdout) : { agentMessages: [] }) };
}

function intentRecords(proj: string): string[] {
  const dir = join(proj, "aidlc", "spaces", "default", "intents");
  if (!existsSync(dir)) return [];
  // Dot-dirs are hook plumbing (the Stop hook's .aidlc-engine/hooks-health
  // heartbeat lands here on every turn), not intent records.
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name);
}

function scopeFiles(proj: string): string[] {
  const dir = join(proj, ".codex", "scopes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.startsWith("aidlc-") && f.endsWith(".md"))
    .map((f) => f.slice("aidlc-".length, -".md".length));
}

// Offline: the shipped Codex tools only, no codex binary and no model. An agent
// can record a scope before it creates the work; with no work to go to, the row
// lands in the space's own audit record under intents/.
describe("t-exec-codex-compose-front - what the journey counts as a piece of work", () => {
  test.skipIf(!existsSync(CODEX_DIST))(
    "a scope recorded before the work is created leaves AI-DLC's own record, not a second piece of work",
    async () => {
      const { proj, root } = setupCodexProject();
      await withCodexFixture(root, () => rmSync(root, { recursive: true, force: true }), () => {
        const engine = (...args: string[]) => {
          const r = spawnSync(
            process.execPath,
            ["--config=.codex/tools/aidlc-bunfig.toml", "--no-env-file", ".codex/tools/aidlc.ts", "engine", ...args],
            {
              cwd: proj,
              encoding: "utf-8",
              // The dispatcher takes a project variable before its working
              // directory; pinned so an inherited one cannot take the writes.
              env: { ...process.env, AIDLC_PROJECT_DIR: proj },
              timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS),
            },
          );
          expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
        };
        engine("scope", "detect", "--scope", "classic", "--input", TASK);
        engine("intent", "create", "--scope", "classic", "--arguments", TASK, "--label", "frost-warning");
        const registry = JSON.parse(
          readFileSync(join(proj, "aidlc", "spaces", "default", "intents", "intents.json"), "utf-8"),
        ) as Array<{ dirName: string }>;
        expect(registry).toHaveLength(1);
        expect(intentRecords(proj)).toEqual([registry[0].dirName]);
      });
    },
    deterministicCaseTimeoutMs(),
  );
});

describe("t-exec-codex-compose-front - interactive compose over exec + exec resume", () => {
  test.skipIf(SKIP_REASON !== null)(
    `beat 1 stops at the gate with nothing written; beat 2 resume-approves and creates the intent${SKIP_REASON ? ` [SKIP: ${SKIP_REASON}]` : ""}`,
    async () => {
      const deadlineMs = performance.now() + TEST_TIMEOUT_MS;
      const { proj, home, root } = setupCodexProject();
      await withCodexFixture(root, () => rmSync(root, { recursive: true, force: true }), () => {
        // Beat 1: the compose front. The turn must END at a human question
        // (the proposal gate, or - conductor-forwarding variance - the
        // engine's cold-start compose offer) with NOTHING written.
        const b1 = codexTurn(
          proj,
          home,
          `$aidlc compose "${TASK}"`,
        );
        expect(b1.rc, codexExecDiagnostic(b1)).toBe(0);
        const b1Session = b1.sessionId;
        expect(b1Session).toBeDefined();
        expect(intentRecords(proj)).toEqual([]);

        // If the verb was dropped and the engine asked the compose OFFER
        // instead of the proposal gate, answer "compose" in-session; the
        // next turn must land on the gate. Still: nothing written yet.
        // Gate detection: the reply is already the approval gate offering
        // choices when it speaks of approving OR of choosing among the plan
        // options (a live phrasing: "Please choose one of the plan options
        // above to continue.").
        let gateOut = gateText(b1);
        let gateDiagnostic = codexExecDiagnostic(b1);
        if (!/approv|choose/i.test(gateOut)) {
          expect(/compose/i.test(gateOut), gateDiagnostic).toBe(true);
          const offerTurn = codexTurn(proj, home, "compose", { resume: true });
          expect(offerTurn.rc, codexExecDiagnostic(offerTurn)).toBe(0);
          expect(offerTurn.sessionId).toBe(b1Session);
          gateOut = gateText(offerTurn);
          gateDiagnostic = codexExecDiagnostic(offerTurn);
        }
        // The conductor rendered the approve/edit/reject gate in a completed
        // root assistant message, even if its final message was just a reminder.
        expect(/approv|choose/i.test(gateOut), gateDiagnostic).toBe(true);
        expect(/reject/i.test(gateOut), gateDiagnostic).toBe(true);
        expect(intentRecords(proj)).toEqual([]);
        expect(
          existsSync(join(proj, "aidlc", "spaces", "default", "intents", "active-intent")),
        ).toBe(false);

        // Beat 2: answer the gate in the SAME session.
        const b2 = codexTurn(proj, home, "Approve", { resume: true });
        expect(b2.rc, codexExecDiagnostic(b2)).toBe(0);
        expect(b2.sessionId).toBe(b1Session);

        const records = intentRecords(proj);
        expect(records.length).toBe(1);
        const rec = join(proj, "aidlc", "spaces", "default", "intents", records[0]);
        const state = readFileSync(join(rec, "aidlc-state.md"), "utf-8");
        expect(state).toContain("# AI-DLC State Tracking");
        const auditDir = join(rec, "audit");
        const audit = readdirSync(auditDir)
          .filter((f) => f.endsWith(".md"))
          .map((f) => readFileSync(join(auditDir, f), "utf-8"))
          .join("\n");
        expect(audit).toContain("**Event**: WORKFLOW_STARTED");

        // The state's Scope field names the stock scope the creation resolved
        // against, through the on-disk registry, and a CUSTOM plan carries its
        // Plan line. No scope file was written: the registry holds stock only.
        const scope = getField(state, "Scope") ?? "";
        expect(STOCK_SCOPES.has(scope)).toBe(true);
        expect(scopeFiles(proj)).toContain(scope);
        const grid = JSON.parse(
          readFileSync(join(proj, ".codex", "tools", "data", "scope-grid.json"), "utf-8"),
        );
        expect(Object.keys(grid)).toContain(scope);
        expect(scopeFiles(proj).filter((s) => !STOCK_SCOPES.has(s))).toEqual([]);
        // The plan is named as the gate showed it, never after the scope it runs on.
        expect(state).toMatch(/^- \*\*Plan\*\*: (?:[a-z0-9][a-z0-9-]*|tailored plan)$/m);
      }, deadlineMs);
    },
    TEST_TIMEOUT_MS,
  );
});
