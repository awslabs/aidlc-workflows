// covers: file:tests/harness/fixtures.ts
//
// t177-workspace-journey-fixture.test.ts — the DETERMINISTIC self-test for the
// workspace-journey fixture (setupWorkspaceJourney). The live journey legs
// (t-journey-workspace.sdk / t-acp-kiro-journey-workspace /
// t-exec-codex-journey-workspace) burn real tokens and are flaky-by-nature; this
// test proves the SHARED fixture is correct WITHOUT any LLM, so the fixture is
// unit-verifiable on its own.
//
// It asserts, purely on disk, for each harness:
//   - the shipped dist/<harness>/ shell landed (engine dir + the aidlc/ memory
//     shell with the default space),
//   - repo-a/.git and repo-b/.git exist as IMMEDIATE children of the root,
//   - discoverSiblingRepos(root) === ["repo-a","repo-b"] (sorted and deduped, the
//     exact set `intent-create` repo discovery would capture),
//   - NO intent is pre-created (listIntents(root) is empty; the journey creates one live),
//   - the workspace root is a fresh os.tmpdir() path, NOT nested under
//     .claude/worktrees/ (so the construction-worktree guard, a structural git
//     check, passes when the journey forks worktrees in the siblings),
//   - cleanupWorkspaceJourney removes the tmp root.
//
// And on a made-up state file: withoutLastUpdated, which the journeys compare a
// piece of work with, hides the time of its Last Updated line and nothing else.
//
// The lib readers are pure projectDir-keyed path scans, identical across
// harnesses (the packager substitutes only the harness-dir token), so importing
// them from the claude dist exercises every harness's seeded root correctly.

import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS,
} from "../harness/test-budget.ts";
import { describe, expect, test, setDefaultTimeout } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

// Generous per-case budget: setupWorkspaceJourney does a full dist-shell cpSync
// plus eight git invocations across two repos, which can exceed bun's 5s default
// on a loaded CI box. This is pure fs/git work - no LLM - so a wide cap never
// masks a real hang.
const CASE_TIMEOUT_MS = NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS;
import {
  cleanupWorkspaceJourney,
  setupWorkspaceJourney,
  withoutLastUpdated,
} from "../harness/fixtures.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";
import { discoverSiblingRepos, listIntents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

describe("t177 workspace-journey fixture (deterministic, no LLM)", () => {
  for (const harness of HARNESS_MATRIX) {
    test(`${harness.name}: seeds the shell + two sibling repos, no pre-created intent`, () => {
      const journey = setupWorkspaceJourney(harness.name);
      try {
        // The root is a fresh tmpdir, NOT nested under .claude/worktrees/ (the
        // construction-worktree guard's requirement — see the fixture comment).
        expect(journey.root.includes(`${join(".claude", "worktrees")}`)).toBe(false);

        const engineDir = join(journey.root, harness.manifest.harnessDir);
        expect(existsSync(engineDir)).toBe(true);
        for (const rootFile of harness.capabilities.rootFiles) {
          expect(existsSync(join(journey.root, rootFile)), `${harness.name}: ${rootFile}`).toBe(
            true,
          );
        }

        // The sibling aidlc/ memory shell landed (the default space's memory),
        // so the rule-layer resolver finds the method.
        expect(existsSync(join(journey.root, "aidlc", "spaces", "default", "memory"))).toBe(true);
        expect(existsSync(join(journey.root, "aidlc", ".aidlc-engine", "clone-id"))).toBe(true);

        expect(journey.repoA).toBe(join(journey.root, "repo-a"));
        expect(journey.repoB).toBe(join(journey.root, "repo-b"));
        expect(existsSync(join(journey.repoA, ".git"))).toBe(true);
        expect(existsSync(join(journey.repoB, ".git"))).toBe(true);
        // The seed source file each repo carries (so a reverse-engineering scan
        // has real content and construction sees a checkout).
        expect(existsSync(join(journey.repoA, "main.py"))).toBe(true);
        expect(existsSync(join(journey.repoB, "main.py"))).toBe(true);

        // The exact set `intent-create` discovery would capture: sorted, deduped, with
        // the engine dir + the aidlc roof excluded.
        expect(discoverSiblingRepos(journey.root)).toEqual(["repo-a", "repo-b"]);

        // No intent is pre-created - the journey's step 1 auto-creates it live.
        expect(listIntents(journey.root)).toEqual([]);
      } finally {
        cleanupWorkspaceJourney(journey);
      }
      expect(existsSync(journey.root)).toBe(false);
    }, CASE_TIMEOUT_MS);
  }
});

describe("t177 withoutLastUpdated: one piece of work compared across a turn (deterministic, no LLM)", () => {
  const STAMP = "- **Last Updated**: 2026-03-02T10:00:00Z";
  const LATER = "- **Last Updated**: 2026-03-02T10:02:30Z";
  const STATE = `# AI-DLC State Tracking

## Project Information
- **Project**: a page that lists the opening hours
- **Scope**: feature
- **Start Date**: 2026-03-02T09:58:00Z
- **Active Agent**: aidlc-product-agent

## Execution Plan Summary
- **Completed**: 3
- **In Progress**: intent-capture

## Stage Progress
- [x] state-init \u2014 EXECUTE
- [-] intent-capture \u2014 EXECUTE
- [ ] market-research \u2014 EXECUTE

## Current Status
- **Lifecycle Phase**: IDEATION
- **Current Stage**: intent-capture
- **Next Stage**: market-research
- **Status**: Running
${STAMP}

## Session Resume Point
- **Last Completed Stage**: state-init
`;
  const same = (after: string, before = STATE) => withoutLastUpdated(after) === withoutLastUpdated(before);

  test("a later time on the Last Updated line is no difference", () => {
    expect(withoutLastUpdated(STATE.replace(STAMP, LATER))).toBe(withoutLastUpdated(STATE));
  });

  test("every other line, changed or gone, is still a difference", () => {
    const lines = STATE.split("\n");
    lines.forEach((line, at) => {
      if (line === STAMP) return;
      // The later time goes with it, as a turn that did both would leave the file.
      const edited = (...put: string[]) => lines.toSpliced(at, 1, ...put).join("\n").replace(STAMP, LATER);
      expect(same(edited(`${line} x`)), `changed: ${line}`).toBe(false);
      expect(same(edited()), `gone: ${line}`).toBe(false);
    });
    expect(same(STATE.replace("09:58:00Z", "09:59:00Z")), "another line's time").toBe(false);
    expect(same(STATE.replaceAll("\n", "\r\n")), "line endings").toBe(false);
  });

  test("a Last Updated line that is gone, holds no time, or stands twice is still a difference", () => {
    expect(same(STATE.replace(`${STAMP}\n`, "")), "gone").toBe(false);
    expect(same(STATE.replace(STAMP, "- **Last Updated**:")), "emptied").toBe(false);
    expect(same(STATE.replace(STAMP, "- **Last Updated**: today")), "no time").toBe(false);
    expect(same(STATE.replace(STAMP, `${LATER} x`)), "more than a time").toBe(false);
    expect(same(STATE.replace(STAMP, `${STAMP}\n${LATER}`)), "a second line").toBe(false);
    expect(same(`${STATE}${LATER}\n`, `${STATE}${STAMP}\n`), "the second line's time").toBe(false);
  });
});
