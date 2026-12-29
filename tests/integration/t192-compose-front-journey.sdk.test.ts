// covers: file:skills/aidlc/SKILL.md, file:agents/aidlc-composer-agent.md
//
// t192-compose-front-journey.sdk.test.ts - the P2 front-composer journey (sdk).
//
// t189 proved dispatch-to-gate (P0: no write before approval). This test
// proves the P2 half: on APPROVE, the conductor's composer block drives the
// same-turn creation - the whole front arc in ONE /aidlc invocation - and a
// composed plan belongs to that piece of work unless the person saves it.
//
//   drive:     `/aidlc compose "<task no stock scope fits>"` on a fresh project.
//   conductor: dispatches the composer -> proposal -> gate -> intent-create on
//              the plan's stock base with its --skip/--add changes - NO second
//              /aidlc invocation.
//   case 1:    Approve. No scope file is written: the scope library keeps its
//              11 files and 11 grid keys, and the created state runs a stock
//              scope with a `Plan: <name>` line (the name the gate showed) and stage
//              suffixes that differ from that scope's grid.
//   case 2:    Approve and save as scope. The creation the engine names for
//              that pick saves it (`--save-as`), so a 12th scope lands
//              (durable record + harness pair) carrying the running plan,
//              keywords: [] (inferability is an explicit choice, never a side
//              effect) and the four approved settings in the loader's words.
//
// Assertions stay at the JOURNEY level (disk + tool results), tolerant of
// conversational variance - NEVER on assistantText. The composer matches a
// stock scope when its final grid is within two stages of that scope's grid
// at a compatible depth, and a matched plan has no Plan line and no save
// option, so the task keeps every stock grid at least five stages away (see
// TASK). A stock match here means the composer reversed three or more of the
// stages the task settles: a real failure, never a flake.
//
// It SPENDS TOKENS - driveAidlc drives the real /aidlc on Opus/Bedrock. Gated
// on claude-CLI presence (driveAidlc marks it SDK-dependent).

import {
  liveCaseTimeoutMs,
  LIVE_LONG_OPERATION_TIMEOUT_MS,
  remainingOperationTimeoutMs,
  fileCleanupReserveMs,
} from "../harness/test-budget.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assertToolResultContains } from "../harness/assert.ts";
import { assertComposedScopeFile, assertComposedScopeSettings } from "../harness/composed-scope.ts";
import {
  cleanupTestProject,
  setupIntegrationProject,
} from "../harness/fixtures.ts";
import { type AnswerScript, driveAidlc } from "../harness/sdk-drive.ts";

const TIMEOUT_S = Number.parseInt(process.env.AIDLC_TEST_TIMEOUT ?? String(LIVE_LONG_OPERATION_TIMEOUT_MS / 1000), 10);
const LIVE_WORK_TIMEOUT_MS = Number.isFinite(TIMEOUT_S) && TIMEOUT_S > 0
  ? TIMEOUT_S * 1000 : LIVE_LONG_OPERATION_TIMEOUT_MS;
// Setup and cleanup allowances belong to the case; calls share its remaining work.
const TEST_TIMEOUT_MS = liveCaseTimeoutMs(LIVE_WORK_TIMEOUT_MS);

const INIT_STATE_SUMMARY = "State initialized:";

// A task no stock grid comes near. Its words and the composer's own rules for
// a new project settle 16 of the 30 stages after initialization: market
// research, feasibility, approval handoff, code generation, build and test,
// the deployment pipeline and its execution, observability, incident response,
// performance validation and feedback optimization run; team formation, both
// mockup stages, user stories and delivery planning do not (one small team,
// no screens, one small service). However the composer sets the other 14,
// every stock grid differs on at least five of those 16, and a match needs two
// or fewer differences.
const TASK =
  "build a new small text-message service, with no app or web pages, that warns the fruit growers in our valley of frost each evening; we are a team of three. First research whether growers would pay for it and check that the weather data we need exists at a price we can pay, then build it with tests, deploy it, add monitoring and an on-call runbook, load-test it so every warning goes out within five minutes, and plan how we tune it from the first month of real use";

// Approve every gate: the composer block pins the gate options to lead with
// Approve; any other menu (e.g. the offer confirm) also takes the fallback.
const APPROVE_ALL = {
  kind: "byHeader" as const,
  map: {},
  fallback: { labelContains: "Approve" },
};
// Take the save option at the plan gate, whatever its exact words ("Approve and
// save", "Save as scope" are the person's same pick); the name question that
// follows offers the composer's suggested name first, and a menu with no save
// option takes the default pick.
const APPROVE_AND_SAVE: AnswerScript = {
  kind: "pick",
  pick: (question) => {
    const save = question.options.find((option) => /save/i.test(option.label));
    return save === undefined ? undefined : { label: save.label };
  },
};

const STOCK_SCOPES = new Set([
  "bugfix", "enterprise", "feature", "infra", "mvp", "poc", "refactor",
  "security-patch", "classic", "workshop", "express",
]);

type Grid = Record<string, { stages?: Record<string, string> }>;

function activeState(proj: string): string {
  const spaceCursor = join(proj, "aidlc", "active-space");
  const space = existsSync(spaceCursor)
    ? readFileSync(spaceCursor, "utf-8").trim() || "default"
    : "default";
  const intentsDir = join(proj, "aidlc", "spaces", space, "intents");
  const rec = readFileSync(join(intentsDir, "active-intent"), "utf-8").trim();
  return readFileSync(join(intentsDir, rec, "aidlc-state.md"), "utf-8");
}

function planOf(state: string): Record<string, string> {
  const plan: Record<string, string> = {};
  for (const m of state.matchAll(/^- \[.\] (\S+) \u2014 (EXECUTE|SKIP)\b/gm)) plan[m[1]] = m[2];
  return plan;
}

async function drive(proj: string, answerScript: AnswerScript, stopAfter: string, deadlineMs: number) {
  return driveAidlc(`/aidlc compose "${TASK}"`, {
    projectDir: proj,
    answerScript,
    timeoutMs: remainingOperationTimeoutMs(LIVE_WORK_TIMEOUT_MS, {
      deadlineMs, reserveMs: fileCleanupReserveMs(TEST_TIMEOUT_MS), phase: "integration SDK drive",
    }),
    stopAfterToolResult: { toolName: "Bash", resultIncludes: stopAfter },
  });
}

describe("t192 front composer journey (/aidlc compose -> approve -> creation, sdk live)", () => {
  test(
    "approve creates the plan for this piece of work and writes no scope file",
    async () => {
      const deadlineMs = Date.now() + TEST_TIMEOUT_MS;
      const proj = setupIntegrationProject({ noAidlcDocs: true, stripEnvScope: true });
      try {
        const scopesDir = join(proj, ".claude", "scopes");
        const gridPath = join(proj, ".claude", "tools", "data", "scope-grid.json");
        expect(readdirSync(scopesDir).filter((f) => f.endsWith(".md")).length).toBe(11);

        const r = await drive(proj, APPROVE_ALL, INIT_STATE_SUMMARY, deadlineMs);

        expect(r.askedQuestions.length).toBeGreaterThanOrEqual(1);
        assertToolResultContains(r, "Bash", INIT_STATE_SUMMARY);
        expect(readdirSync(scopesDir).filter((f) => f.endsWith(".md")).length).toBe(11);
        expect(Object.keys(JSON.parse(readFileSync(gridPath, "utf-8")) as Grid).length).toBe(11);
        expect(existsSync(join(proj, "aidlc", "scopes"))).toBe(false);
        const state = activeState(proj);
        const scope = /^- \*\*Scope\*\*: (\S+)$/m.exec(state)?.[1] ?? "";
        expect(STOCK_SCOPES.has(scope)).toBe(true);
        // The plan is named as the gate showed it, never after the scope it runs on.
        expect(state).toMatch(/^- \*\*Plan\*\*: (?:[a-z0-9][a-z0-9-]*|tailored plan)$/m);
        const stock = (JSON.parse(readFileSync(gridPath, "utf-8")) as Grid)[scope]?.stages ?? {};
        const plan = planOf(state);
        const changed = Object.keys(plan).filter(
          (slug) => slug !== "reverse-engineering" && plan[slug] !== (stock[slug] ?? "SKIP"),
        );
        expect(changed.length).toBeGreaterThan(0);
        const projectLine = state.split("\n").find((line) => line.startsWith("- **Project**:"));
        expect(projectLine).toBe(`- **Project**: ${TASK}`);
      } finally {
        cleanupTestProject(proj);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "approve and save keeps the plan as a scope after the same-turn creation",
    async () => {
      const deadlineMs = Date.now() + TEST_TIMEOUT_MS;
      const proj = setupIntegrationProject({ noAidlcDocs: true, stripEnvScope: true });
      try {
        const scopesDir = join(proj, ".claude", "scopes");
        const gridPath = join(proj, ".claude", "tools", "data", "scope-grid.json");

        const r = await drive(proj, APPROVE_AND_SAVE, "Saved as scope", deadlineMs);

        expect(r.askedQuestions.length).toBeGreaterThanOrEqual(1);
        assertToolResultContains(r, "Bash", INIT_STATE_SUMMARY);
        assertToolResultContains(r, "Bash", "Saved as scope");
        // A 12th scope: the harness pair and its durable record.
        const grid = JSON.parse(readFileSync(gridPath, "utf-8")) as Grid;
        expect(Object.keys(grid).length).toBe(12);
        const savedName = Object.keys(grid).find((k) => !STOCK_SCOPES.has(k));
        if (savedName === undefined) throw new Error("No saved scope in grid");
        expect(existsSync(join(proj, "aidlc", "scopes", `${savedName}.md`))).toBe(true);
        assertComposedScopeSettings(assertComposedScopeFile(scopesDir, savedName));
        const state = activeState(proj);
        const plan = planOf(state);
        const saved = grid[savedName].stages ?? {};
        for (const slug of Object.keys(plan)) {
          if (slug === "reverse-engineering") continue;
          expect(saved[slug], slug).toBe(plan[slug]);
        }
      } finally {
        cleanupTestProject(proj);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
