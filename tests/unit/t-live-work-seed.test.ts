// covers: file:tests/harness/live-work-seed.ts
//
// The t126 and t138 live legs start from seeded work. This runs each seed on its
// own, on a fresh project, the step the live legs run before their first turn:
// the work's description, as the stages read it for `[desc]`, is the person's
// request and never the engine's "[Project description]" placeholder, which no
// person's start makes.
//
// It then types each leg's line over its seeded work and runs the skill's first
// command: the answer is the work's own first stage, picked up where it stands,
// with no question first. A question there is one the leg never meant to ask,
// and the SDK drive can answer it only when the agent puts it in the question
// box.
//
// Mechanism: CLI - the project's own `intent-create` and `project-description`,
// the Claude Code human-turn hook and `next --entry`; no agent runs.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { next, say } from "../harness/aidlc-input-corpus.ts";
import { cleanupTestProject, setupIntegrationProject } from "../harness/fixtures.ts";
import { T126_SEED, T138_SEED, liveLegLine, seedLiveWork } from "../harness/live-work-seed.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const projects: string[] = [];
afterEach(() => {
  for (const proj of projects.splice(0)) cleanupTestProject(proj);
});

const LEGS = [["t126", T126_SEED, "intent-capture"], ["t138", T138_SEED, "requirements-analysis"]] as const;

describe("live leg seeds carry the person's request", () => {
  for (const [leg, seed] of LEGS) {
    test(`${leg}: the seeded work's description is the request the leg types`, () => {
      const proj = setupIntegrationProject({ noAidlcDocs: true });
      projects.push(proj);
      seedLiveWork(proj, seed, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
    });
  }
});

function questionFiles(proj: string): string[] {
  const dir = join(proj, "aidlc", ".aidlc-engine", "sessions", "questions");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
}

describe("the line each live leg types picks its seeded work up", () => {
  for (const [leg, seed, stage] of LEGS) {
    test(`${leg}: the first step after the leg's line is the seeded work's ${stage} stage, with no question first`, async () => {
      const proj = setupIntegrationProject({ noAidlcDocs: true });
      projects.push(proj);
      seedLiveWork(proj, seed, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
      const said = await say(proj, liveLegLine(seed), "claude");
      expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);

      const { directive, out } = await next(proj, ["--entry"]);
      expect(directive?.kind, out).toBe("run-stage");
      expect(directive?.stage, out).toBe(stage);
      const notices = Array.isArray(directive?.change_notices) ? directive.change_notices.map(String) : [];
      expect(notices.some((line) => line.startsWith("Picking up where we left off, at ")), out).toBe(true);
      expect(questionFiles(proj), out).toEqual([]);
    });
  }
});
