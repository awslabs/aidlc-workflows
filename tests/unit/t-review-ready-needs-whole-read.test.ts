import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const TOOLS = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools");
const UTIL = join(TOOLS, "aidlc-utility.ts");
const STATE = join(TOOLS, "aidlc-state.ts");
const LOG = join(TOOLS, "aidlc-log.ts");
const REVIEWER = "aidlc-product-lead-agent";

const projects: string[] = [];
afterAll(() => {
  for (const p of projects) cleanupTestProject(p);
});

function run(tool: string, args: string[], p: string, env: Record<string, string> = {}): { status: number; out: string } {
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) childEnv[k] = v;
  delete childEnv.AWS_AIDLC_DEFAULT_SCOPE;
  const res = spawnSync(BUN, [tool, ...args, "--project-dir", p], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...childEnv, AIDLC_UNATTENDED: "1", ...env },
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function reviewWatchedBy(policy: string) {
  const p = createTestProject();
  projects.push(p);
  expect(run(UTIL, ["intent-create", "--scope", "bugfix"], p).status).toBe(0);
  for (const s of ["workspace-scaffold", "workspace-detection", "state-init"]) {
    expect(run(STATE, ["advance", s], p, { AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" }).status).toBe(0);
  }
  const stage = run(STATE, ["get", "Current Stage"], p, { AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" }).out.trim();
  const intents = join(p, "aidlc", "spaces", "default", "intents");
  const record = join(intents, readFileSync(join(intents, "active-intent"), "utf-8").trim());
  const statePath = join(record, "aidlc-state.md");
  const policyLine = `- **Guard Policy**: ${policy} (set by you)`;
  const state = readFileSync(statePath, "utf-8");
  const withPolicy = state.replace(/^- \*\*Guard Policy\*\*: .*$/m, policyLine);
  writeFileSync(statePath, withPolicy === state ? `${state.trimEnd()}\n${policyLine}\n` : withPolicy);
  const dir = join(record, "inception", stage);
  mkdirSync(dir, { recursive: true });
  const artifact = join(dir, "requirements.md");
  const questions = join(dir, "requirements-analysis-questions.md");
  writeFileSync(artifact, "# Requirements\n\nOne.\nTwo.\n");
  writeFileSync(questions, "# Questions\n");
  expect(run(LOG, ["review", "--stage", stage, "--reviewer", REVIEWER, "--iteration", "1"], p).out).toContain('"emitted":"REVIEW_REQUESTED"');
  const dispatch = join(record, ".aidlc-engine", "reviewer-dispatch.json");
  mkdirSync(join(record, ".aidlc-engine"), { recursive: true });
  writeFileSync(dispatch, JSON.stringify({ reviewer: REVIEWER, stage, unit: "u1", exempt: [] }));
  const ledger = join(record, ".aidlc-engine", "reviewer-reads.jsonl");
  const watch = { reviewer: REVIEWER, stage, unit: "u1", dispatched: statSync(dispatch).mtimeMs };
  const read = (path: string, from: number, to: number) =>
    appendFileSync(ledger, `${JSON.stringify({ ...watch, spans: [{ path, from, to }] })}\n`);
  appendFileSync(ledger, `${JSON.stringify({ ...watch, spans: [] })}\n`);
  appendFileSync(
    artifact,
    `\n## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`,
  );
  const ready = () => run(LOG, ["review", "--stage", stage, "--reviewer", REVIEWER, "--iteration", "1", "--verdict", "READY"], p);
  return { p, stage, artifact, questions, dispatch, ledger, read, ready };
}

describe("READY needs a whole read of what the review covers", () => {
  test("a document never opened refuses READY and keeps the review open", () => {
    const { artifact, dispatch, read, ready } = reviewWatchedBy("relaxed");
    read(artifact, 1, 2000);
    const r = ready();
    expect(r.out).toContain("Refusing READY");
    expect(r.out).toContain("requirements-analysis-questions.md (not opened)");
    expect(r.out).not.toContain("requirements.md (");
    expect(r.out).not.toContain('"emitted":"REVIEW_COMPLETED"');
    expect(existsSync(dispatch)).toBe(true);
  });

  test("a document read in part refuses READY and names the lines read", () => {
    const { artifact, questions, read, ready } = reviewWatchedBy("relaxed");
    read(artifact, 1, 3);
    read(questions, 1, 2000);
    const r = ready();
    expect(r.out).toContain("Refusing READY");
    expect(r.out).toMatch(/requirements\.md \(lines 1-3 of \d+\)/);
  });

  test("every document read whole records READY and clears the reads with the dispatch", () => {
    const { artifact, questions, dispatch, ledger, read, ready } = reviewWatchedBy("relaxed");
    read(artifact, 1, 2000);
    read(questions, 1, 2000);
    const r = ready();
    expect(r.out, r.out).toContain('"emitted":"REVIEW_COMPLETED"');
    expect(existsSync(dispatch)).toBe(false);
    expect(existsSync(ledger)).toBe(false);
  });

  test("reads kept for an earlier dispatch are not this review's", () => {
    const { stage, artifact, questions, dispatch, ledger, read, ready } = reviewWatchedBy("relaxed");
    read(artifact, 1, 2000);
    read(questions, 1, 2000);
    const later = (statSync(dispatch).mtimeMs + 5000) / 1000;
    utimesSync(dispatch, later, later);
    const watch = { reviewer: REVIEWER, stage, unit: "u1", dispatched: statSync(dispatch).mtimeMs };
    appendFileSync(ledger, `${JSON.stringify({ ...watch, spans: [] })}\n`);
    const r = ready();
    expect(r.out).toContain("Refusing READY");
    expect(r.out).toContain("requirements.md (not opened)");
  });

  test("under Guard Policy off the reviewer-scope fence stands aside, and so does this check", () => {
    const { ready } = reviewWatchedBy("off");
    expect(ready().out).toContain('"emitted":"REVIEW_COMPLETED"');
  });
});
