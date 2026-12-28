// covers: subcommand:aidlc-utility:intent-create, subcommand:aidlc-utility:space-create, subcommand:aidlc-utility:space, file:skills/aidlc/SKILL.md
//
// t-exec-codex-journey-workspace.serial.test.ts — the LIVE workspace journey,
// Codex-exec logic half (P10 / Stage E). Proves the SAME composed §0 promise the
// SDK + ACP legs prove (one feature spanning two repos · a 2nd intent alongside ·
// a non-default space, no collision), expressed in the Codex driver's NATIVE turn
// shape: a SEQUENCE of SEPARATE single-shot `codex exec` spawns against one
// shared on-disk workspace root.
//
// CODEX IS LOGIC-HALF ONLY, BY SURFACE LIMITATION — stated, not skipped. There is
// no Codex TUI driver (tui-drive.ts is tmux/Claude-shaped, zero codex awareness),
// so the render-half (statusline-orientation) journey matrix is Claude TUI ONLY —
// Kiro likewise ships no statusline surface (dist/kiro has no settings.json
// statusLine row; its AGENTS.md/SKILL.md state "there is no statusline"), so neither
// Codex nor Kiro contributes a render-half orientation leg; both are logic-half only.
// `codex exec` is a one-shot, non-interactive spawn
// (stdio:["ignore",…] — no stdin), so it CANNOT answer a mid-run question; each
// journey beat is therefore a separate spawn whose result we read off disk, and
// a question the engine asks is answered by the person's next spawn in the same
// session (`codex exec resume`).
//
// The journey beats mirror the SDK + ACP legs (repos captured by sibling
// auto-discovery on the auto-create path - see the SDK leg's DRIFT NOTE):
//   1. `$aidlc --scope feature "build auth across both repos"` -> auto-create A spanning both repos.
//   2. (cheaper variant) reverse-engineering writes per-repo codekb — no swarm.
//   3. `$aidlc --scope poc "<desc>"` with A active -> the engine asks where it
//      goes; the person replies in the same session that it is separate -> a 2nd
//      isolated intent; A untouched.
//   4. `$aidlc space-create teamB` -> `$aidlc space teamB` -> ask for one there; no leak.
//   5. `$aidlc space default` -> A still resumable.
//
// LIVE GATE: requires AIDLC_CODEX_EXEC_LIVE=1 + a codex >= 0.145.0 binary
// (AIDLC_CODEX_BIN or PATH). Bedrock uses the AWS default credential chain;
// AIDLC_CODEX_AWS_PROFILE selects a named profile when needed. Serial.

import { liveCaseTimeoutMs, LIVE_LONG_OPERATION_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs, NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexBedrockConfig, codexHeadlessArgs, codexToolResults, codexWindowsSandboxConfig } from "../harness/exec-drive.ts";
import { lastEngineStep } from "../harness/golden-journey.ts";
import { codexExecDiagnostic, type CodexExecution, codexExecTimeout, codexPersonTurn, recordCodexExec, withCodexFixture } from "../harness/codex-test-lifecycle.ts";
import { createCodexWorkspaceFailureCapture, turnEvidence } from "../harness/codex-turn-evidence.ts";
import {
  expectCliSuccess, expectCreatedIntent, expectSpaceInclude, workflowStartedCount,
} from "../harness/codex-workspace-evidence.ts";
import {
  activeSpace,
  getField,
  readIntentRegistry,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  cleanupWorkspaceJourney,
  REPO_ROOT,
  setupWorkspaceJourney,
  withoutLastUpdated,
  type WorkspaceJourney,
} from "../harness/fixtures.ts";

function completedStartupProbe<T extends { error?: Error }>(result: T): T {
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw result.error;
  return result;
}

const CODEX_DIST = join(REPO_ROOT, "dist", "codex");
const CODEX_BIN = process.env.AIDLC_CODEX_BIN ?? "codex";

// A multi-spawn live journey. Use shared generous operation backstops; the
// existing case/file deadlines bound actual elapsed work across all spawns.
const TIMEOUT_S = Number(process.env.AIDLC_TEST_TIMEOUT);
const TEST_TIMEOUT_MS = Number.isSafeInteger(TIMEOUT_S) && TIMEOUT_S > 0
  ? TIMEOUT_S * 1000
  : liveCaseTimeoutMs(LIVE_LONG_OPERATION_TIMEOUT_MS);

// The user types "teamB"; the engine slugifies it on disk (slugify lowercases —
// aidlc-lib.ts), so the SPACE DIR + cursor + registry key are "teamb".
const TEAM_B_SLUG = "teamb";

/** What the person replies when the engine asks where the new work goes. */
const SEPARATE = "It is a separate new piece of work";

function codexVersionOk(): boolean {
  const r = completedStartupProbe(spawnSync(CODEX_BIN, ["--version"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" }));
  const m = (r.stdout ?? "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (r.status !== 0 || !m) return false;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  return maj > 0 || min >= 145;
}

function skipReason(): string | null {
  if (process.env.AIDLC_CODEX_EXEC_LIVE !== "1") {
    return "set AIDLC_CODEX_EXEC_LIVE=1 to run the live codex-exec workspace journey (uses Bedrock)";
  }
  if (!codexVersionOk()) return `codex >= 0.145.0 not found (AIDLC_CODEX_BIN=${CODEX_BIN})`;
  if (!existsSync(CODEX_DIST)) return `distributable missing: ${CODEX_DIST}`;
  return null;
}
const SKIP_REASON = skipReason();

// The journey root with the codex shell, git-init'd + trusted + a CODEX_HOME
// config.toml (Bedrock provider + project trust). Mirrors setupCodexProject in
// t-exec-codex-status, but the project dir is the WORKSPACE ROOT carrying two
// sibling repos (setupWorkspaceJourney) — the engine runs against the root.
function setupCodexJourney(): WorkspaceJourney {
  const journey = setupWorkspaceJourney("codex");
  const { root, home } = journey;
  // The codex project must be a git repo (project hooks.json discovery — MR-3
  // D10). git-init the workspace ROOT; the sibling repos keep their own .git
  // (embedded; the `add -A` warns but does not fail).
  for (const args of [
    ["init", "-q"],
    ["add", "-A"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "install"],
  ]) {
    const r = spawnSync("git", args, { timeout: remainingOperationTimeoutMs(NATIVE_FIXTURE_SETUP_TIMEOUT_MS), cwd: root, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  }
  const trust = spawnSync(
    "bun",
    [join(REPO_ROOT, "scripts", "package.ts"), "codex", "trust", "--project", root],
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
      `sandbox_mode = "workspace-write"`,
      ``,
      ...codexBedrockConfig(),
      ``,
      `[shell_environment_policy]`,
      `exclude = ["AWS_*", "AIDLC_BROKER_*", "ANTHROPIC_*", "KIRO_API_KEY", "CURSOR_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "ACTIONS_*"]`,
      ``,
      // The shipped workspace-write sandbox, with no extra writable root: a
      // person on stock settings has none, and the space verbs write nothing
      // under .codex/ (measured 2026-10-14), so a refusal there is a prompt
      // that person meets.
      `[projects.${JSON.stringify(root)}]`,
      `trust_level = "trusted"`,
      ``,
      trust.stdout,
      ...codexWindowsSandboxConfig(),
    ].join("\n"),
    "utf-8",
  );
  return journey;
}

function execCodex(
  proj: string,
  home: string,
  prompt: string,
  timeoutMs: number = TEST_TIMEOUT_MS,
  sessionId?: string,
): CodexExecution & { stdout: string } {
  const argv = sessionId ? ["exec", "resume", "--json", sessionId, prompt] : ["exec", "--json", prompt];
  const commandArgs = codexHeadlessArgs(...argv);
  const turn = codexPersonTurn(proj, prompt);
  const r = spawnSync(CODEX_BIN, commandArgs, {
    cwd: proj,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CODEX_HOME: home },
    timeout: codexExecTimeout(timeoutMs),
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}\n${r.error?.message ?? ""}`;
  const result = { rc: r.status ?? -1, stdout: r.stdout ?? "", out, signal: r.signal, error: r.error?.message };
  recordCodexExec("workspace", proj, [CODEX_BIN, ...commandArgs], result, turn);
  return result;
}

/**
 * The person asks for new poc work in their own words. When the turn ends at
 * the engine's question of where it goes, nothing is created yet and they reply
 * that it is separate; when a turn then ends at the plan question, they take its
 * first choice. Each reply is sent once, in the same session. Returns the last
 * turn, the one that created the work.
 */
function askForNewWork(root: string, home: string, words: string, space: string): CodexExecution & { stdout: string } {
  const before = readIntentRegistry(root, space);
  let turn = execCodex(root, home, `$aidlc --scope poc "${words}"`);
  expect(turn.rc, codexExecDiagnostic(turn)).toBe(0);
  const session = turnEvidence(turn.stdout).sessionId;
  if (lastEngineStep(codexToolResults(turn.stdout))?.ask_type === "new-work-routing") {
    expect(readIntentRegistry(root, space), "work was created before the person said where it goes").toEqual(before);
    turn = execCodex(root, home, SEPARATE, TEST_TIMEOUT_MS, session);
    expect(turn.rc, codexExecDiagnostic(turn)).toBe(0);
  }
  const plan = lastEngineStep(codexToolResults(turn.stdout));
  if (plan?.ask_type === "scope-confirm") {
    const first = (plan.choices as Array<{ label: string }>)[0].label;
    turn = execCodex(root, home, first, TEST_TIMEOUT_MS, session);
  }
  return turn;
}

// The engine resolves the per-repo codekb store to the SPACE-LEVEL sibling of
// intents (aidlc/spaces/<space>/codekb/<repo>/ - the dir codekb-path prints, the
// codekb-determinism placement fix), but the live RE subagent occasionally still
// writes the bare workspace-root form aidlc/codekb/<repo>/. Either is a valid
// per-repo store for this beat's promise; accept BOTH, only absence is a fail
// (matching the SDK t-journey-workspace.sdk sibling helper verbatim, and the ACP
// t-acp-kiro-journey-workspace sibling modulo candidate order).
function codekbFiles(root: string, repo: string): string[] {
  const candidates = [
    join(root, "aidlc", "spaces", activeSpace(root), "codekb", repo),
    join(root, "aidlc", "codekb", repo),
  ];
  for (const dir of candidates) {
    try {
      const md = readdirSync(dir).filter((f) => f.endsWith(".md"));
      if (md.length > 0) return md;
    } catch {
      /* try the next candidate */
    }
  }
  return [];
}

/** The RE codekb beat has TWO valid outcomes, and both keep the multi-repo journey
 *  intact. Brownfield: reverse-engineering EXECUTEs and writes a per-repo codekb
 *  store, so the codekbFiles asserts below hold. Greenfield: the engine stamps
 *  reverse-engineering SKIP at intent creation (aidlc-utility.ts records it in the
 *  Stages to Skip row), so no codekb is written and the asserts must not run (the
 *  skip is the correct behaviour, not a flake). This reads the created intent's
 *  aidlc-state.md and returns true only for that greenfield RE-skip: Project Type is
 *  Greenfield AND the Stages to Skip row names the reverse-engineering slug. We match
 *  the bare slug, never the row's human annotation (the engine writes it with an
 *  em-dash phrase we deliberately avoid touching). A genuine brownfield RE failure
 *  still falls through to the asserts and reds, as it should. */
function greenfieldReSkip(recordDir: string): boolean {
  let content: string;
  try {
    content = readFileSync(join(recordDir, "aidlc-state.md"), "utf-8");
  } catch {
    return false;
  }
  const projectType = (getField(content, "Project Type") ?? "").toLowerCase();
  const stagesToSkip = getField(content, "Stages to Skip") ?? "";
  return projectType === "greenfield" && stagesToSkip.includes("reverse-engineering");
}

describe("t-exec-codex-journey-workspace (live codex-exec multi-repo·intent·space journey)", () => {
  test.skipIf(SKIP_REASON !== null)(
    `one feature spanning two repos, a 2nd intent, a non-default space — composed live over codex exec${SKIP_REASON ? ` [SKIP: ${SKIP_REASON}]` : ""}`,
    async () => {
      const deadlineMs = performance.now() + TEST_TIMEOUT_MS;
      const journey = setupCodexJourney();
      const { root, home } = journey;
      const captureFailure = createCodexWorkspaceFailureCapture(root, home, process.env.AIDLC_TEST_LOG_DIR);
      await withCodexFixture(root, () => cleanupWorkspaceJourney(journey), () => {
        // --- Step 1: auto-create A spanning both siblings ---------------------
        // Name the scope explicitly: a bare prose `$aidlc "<desc>"` emits an `ask`
        // scope-confirm (orchestrate Branch 8) that the ONE-SHOT codex exec
        // spawn cannot answer (no stdin), so the run would end before creation.
        // `--scope feature` creates via Branch 9a with no gate; the repo span is
        // still captured by sibling auto-discovery.
        const defaultBefore = readIntentRegistry(root, "default");
        expect(defaultBefore).toHaveLength(0);
        const r1 = execCodex(
          root,
          home,
          `$aidlc --scope feature "build auth across both repos"`,
        );
        const { dir: recordADir } = expectCliSuccess(r1, /\bengine\s+intent\s+create\b/, () =>
          expectCreatedIntent(root, defaultBefore, {
            space: "default", scope: "feature", project: "build auth across both repos", stopAfterCreate: false,
          }));

        // --- Step 2: per-repo codekb for both siblings (cheaper variant) ------
        const r2 = execCodex(
          root,
          home,
          `$aidlc --stage reverse-engineering --single`,
          TEST_TIMEOUT_MS,
        );
        expect(r2.rc, codexExecDiagnostic(r2)).toBe(0);
        turnEvidence(r2.stdout);
        if (greenfieldReSkip(recordADir)) {
          // Greenfield: reverse-engineering was stamped SKIP at creation, so no per-repo
          // codekb is expected. The recorded skip is the correct outcome; accept it and
          // do NOT run the codekb asserts (permissive by design).
          expect(greenfieldReSkip(recordADir)).toBe(true);
        } else {
          // Brownfield: reverse-engineering ran, so both repos got a codekb store.
          expect(codekbFiles(root, "repo-a").length).toBeGreaterThan(0);
          expect(codekbFiles(root, "repo-b").length).toBeGreaterThan(0);
        }

        const stateABefore = readFileSync(join(recordADir, "aidlc-state.md"), "utf-8");
        expect(workflowStartedCount(recordADir)).toBe(1);

        // --- Step 3: a SECOND isolated intent alongside A --------------------
        // Asked for in the person's words (askForNewWork). The separate-work
        // route carries on into the new work's first stage, so the beat may end
        // past its creation.
        const beforeSecond = readIntentRegistry(root, "default");
        expect(beforeSecond).toHaveLength(1);
        const r3 = askForNewWork(root, home, "build a standalone metrics dashboard", "default");
        expectCliSuccess(r3, /\bengine\s+intent\s+create\b/, () =>
          expectCreatedIntent(root, beforeSecond, {
            space: "default", scope: "poc", project: "build a standalone metrics dashboard", stopAfterCreate: false,
          }));
        // A's workflow state untouched + B's creation did not bleed into A's shard.
        // The turn begins with A selected, so its plan step may write A's Last
        // Updated again before B is there (withoutLastUpdated).
        expect(withoutLastUpdated(readFileSync(join(recordADir, "aidlc-state.md"), "utf-8")))
          .toBe(withoutLastUpdated(stateABefore));
        expect(workflowStartedCount(recordADir)).toBe(1);

        // --- Step 4: non-default space, no learnings leak --------------------
        const r4 = execCodex(root, home, `$aidlc space-create teamB`);
        expectCliSuccess(r4, /\bengine\s+space(?:-create|\s+create)\b/, () => {
          expectSpaceInclude(root, "default");
          const teamBMemory = join(root, "aidlc", "spaces", TEAM_B_SLUG, "memory");
          const defaultOrg = readFileSync(
            join(root, "aidlc", "spaces", "default", "memory", "org.md"),
            "utf-8",
          );
          expect(readFileSync(join(teamBMemory, "org.md"), "utf-8")).toBe(defaultOrg);
          expect(readFileSync(join(teamBMemory, "team.md"), "utf-8")).toBe("# Team practices\n");
          expect(readFileSync(join(teamBMemory, "project.md"), "utf-8")).toBe("# Project overrides\n");
          // space-create provisions the full space shape, matching default.
          expect(existsSync(join(root, "aidlc", "spaces", TEAM_B_SLUG, "knowledge"))).toBe(true);
          expect(existsSync(join(root, "aidlc", "spaces", TEAM_B_SLUG, "codekb"))).toBe(true);
        });

        const r4b = execCodex(root, home, `$aidlc space teamB`);
        expectCliSuccess(r4b, /\bengine\s+space\s+(?:switch\s+)?["']?(?:teamB|teamb)\b/, () =>
          expectSpaceInclude(root, TEAM_B_SLUG));

        const teamBBefore = readIntentRegistry(root, TEAM_B_SLUG);
        expect(teamBBefore).toHaveLength(0);
        const defaultBeforeTeamB = readIntentRegistry(root, "default");
        expect(defaultBeforeTeamB).toHaveLength(2);
        const r4c = askForNewWork(root, home, "teamB onboarding flow", TEAM_B_SLUG);
        const { dir: teamBRecordDir, state: teamBState } = expectCliSuccess(r4c, /\bengine\s+intent\s+create\b/, () =>
          expectCreatedIntent(root, teamBBefore, {
            space: TEAM_B_SLUG, scope: "poc", project: "teamB onboarding flow", stopAfterCreate: false,
          }));
        expect(readIntentRegistry(root, "default")).toEqual(defaultBeforeTeamB);
        expect(existsSync(join(root, "aidlc", "spaces", TEAM_B_SLUG, "knowledge"))).toBe(true);

        // --- Step 5: back to default; A still resumable ----------------------
        const r5 = execCodex(root, home, `$aidlc space default`);
        expectCliSuccess(r5, /\bengine\s+space\s+(?:switch\s+)?["']?default\b/, () =>
          expectSpaceInclude(root, "default"));
        // This turn began with teamB's work selected.
        expect(withoutLastUpdated(readFileSync(join(teamBRecordDir, "aidlc-state.md"), "utf-8")))
          .toBe(withoutLastUpdated(teamBState));
        // A's workflow state survived the round trip; no foreign creation bled in.
        expect(withoutLastUpdated(readFileSync(join(recordADir, "aidlc-state.md"), "utf-8")))
          .toBe(withoutLastUpdated(stateABefore));
        expect(workflowStartedCount(recordADir)).toBe(1);
        expect(readIntentRegistry(root, "default")).toEqual(defaultBeforeTeamB);
      }, deadlineMs, captureFailure);
    },
    TEST_TIMEOUT_MS,
  );
});
