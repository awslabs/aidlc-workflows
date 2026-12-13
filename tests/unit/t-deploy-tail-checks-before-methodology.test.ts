// covers: function:contextNote, subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:continue
//
// Deployment Pipeline, Deployment Execution and Observability Setup skip when
// the work has nothing to deploy or observe, a call their own steps make from
// the project's files. Their step lists the shipped methodology last and says
// to read it only once the stage has checked that it applies, so a stage that
// skips never reads it:
//   - on every shipped tree, the step counts the methodology at the end of its
//     list and its reading instruction says to check first;
//   - the team's own knowledge is still listed first and read before the check,
//     and a stage taken up after a park, with the person's words, checks first too;
//   - another stage, a stage being revised, one that has already written its
//     questions or files, one taken up again after it skipped, one missing an
//     input it should have, a stage that must run and an isolated run read the
//     whole list first, and a gate shown again carries no count;
//   - every printed Deployment Pipeline result stays within each host's limit.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";

setDefaultTimeout(120_000);

const HARNESSES: ReadonlyArray<readonly [string, string]> = [
  ["claude", ".claude"],
  ["kiro", ".kiro"],
  ["kiro-ide", ".kiro"],
  ["codex", ".codex"],
  ["devin", ".devin"],
  ["cursor", ".cursor"],
  ["opencode", ".aidlc"],
  ["copilot", ".aidlc"],
];
const STAGE_LINE = /^- \[[ x-]\] ([a-z0-9-]+) — EXECUTE$/gm;
const FIXTURE_STATE = readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8");
const FIXTURE_STAGES = [...FIXTURE_STATE.matchAll(STAGE_LINE)].map((match) => match[1] ?? "");
const HOST_ENV = [
  "AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "AIDLC_HARNESS_NAME", "AIDLC_HARNESS_DIR", "AIDLC_RUNTIME_ROOT",
  "AIDLC_RUNTIME_HARNESS_ROOT", "AIDLC_COMPILED_EXECUTABLE", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID", "CODEX_SESSION_ID", "KIRO_SESSION_ID", "OPENCODE", "AIDLC_SESSION_OVERRIDE",
  "AIDLC_SESSION_OVERRIDE_SOURCE", "AIDLC_STOP_HOOK_PROBE", "AWS_AIDLC_DEFAULT_SCOPE",
];
const CHECK_FIRST = "check whether the work has anything for this stage to deploy or observe at all";

type Step = {
  kind: string;
  receipt?: string;
  message?: string;
  inline_context_paths?: string[];
  inline_context_after_check?: number;
  parked_reply?: { words: string; note: string };
  context_note?: string;
  inputs_note?: string;
  consumes_absent?: Array<{ path: string; expected: boolean }>;
};

const projects: string[] = [];
afterAll(() => {
  for (const proj of projects) cleanupTestProject(proj);
});

// The brownfield feature state with `stage` in progress (or being revised):
// every earlier stage done, every later one still to run.
function stateAt(stage: string, mark: "-" | "R" | "?"): string {
  const at = FIXTURE_STAGES.indexOf(stage);
  return FIXTURE_STATE
    .replace(/^(- \*\*Current Stage\*\*: ).*$/m, `$1${stage}`)
    .replace(/^(- \*\*In Progress\*\*: ).*$/m, `$1${stage}`)
    .replace(STAGE_LINE, (line, slug: string) => {
      const index = FIXTURE_STAGES.indexOf(slug);
      return line.replace(/^- \[[ x-]\]/, `- [${index < at ? "x" : index === at ? mark : " "}]`);
    });
}

function limitOf(harness: string, harnessDir: string): number {
  const data = JSON.parse(readFileSync(join(REPO_ROOT, "dist", harness, harnessDir, "tools", "data", "harness.json"), "utf-8")) as {
    directiveMaxBytes?: number;
  };
  return data.directiveMaxBytes ?? 28 * 1024;
}

// `next`, then `continue <receipt>` for every rules part, as the conductor runs them.
// The fixture marks earlier stages done without their files, so an input the
// step finds missing is written and the step is asked for again, unless the
// case keeps the gap.
function deliver(
  harness: string,
  harnessDir: string,
  stage: string,
  options: {
    mark?: "-" | "R" | "?";
    skippedBefore?: true;
    teamFile?: string;
    answered?: true;
    parkedWords?: string;
    args?: string[];
    keepGap?: true;
    written?: string;
    execution?: string;
  } = {},
): { printed: string[]; step: Step } {
  const root = join(REPO_ROOT, "dist", harness);
  const proj = createTestProject();
  projects.push(proj);
  cpSync(join(root, harnessDir), join(proj, harnessDir), { recursive: true });
  cpSync(join(root, "aidlc"), join(proj, "aidlc"), { recursive: true });
  writeFileSync(seededStateFile(proj), stateAt(stage, options.mark ?? "-"), "utf-8");
  if (options.teamFile !== undefined) {
    mkdirSync(join(proj, options.teamFile, ".."), { recursive: true });
    writeFileSync(join(proj, options.teamFile), "# Release\n\nThis CLI is published to the team's package registry.\n", "utf-8");
  }
  if (options.skippedBefore) {
    appendAuditEntry("STAGE_SKIPPED", { Stage: stage, Reason: "No deployable target." }, proj);
  }
  if (options.parkedWords !== undefined) {
    appendAuditEntry("WORKFLOW_PARKED", { Stage: stage, "Person Reply": options.parkedWords }, proj);
  }
  if (options.answered) {
    const dir = join(seededRecordDir(proj), "operation", stage);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${stage}-questions.md`), "## Question 1\nWhich strategy?\n\n[Answer]: Rolling\n", "utf-8");
  }
  if (options.written !== undefined) {
    const dir = join(seededRecordDir(proj), "operation", stage);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, options.written), "# Draft\n", "utf-8");
  }
  if (options.execution !== undefined) {
    const graphFile = join(proj, harnessDir, "tools", "data", "stage-graph.json");
    const graph = JSON.parse(readFileSync(graphFile, "utf-8")) as Array<{ slug: string; execution: string }>;
    for (const node of graph) if (node.slug === stage) node.execution = options.execution;
    writeFileSync(graphFile, JSON.stringify(graph), "utf-8");
  }
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of HOST_ENV) delete env[key];
  const printed: string[] = [];
  const reach = (): Step => {
    let args = options.args ?? ["next"];
    for (let hop = 0; hop < 20; hop++) {
      const run = Bun.spawnSync([process.execPath, join(proj, harnessDir, "tools", "aidlc-orchestrate.ts"), ...args], {
        cwd: proj,
        env,
      });
      const stdout = run.stdout.toString();
      expect(run.exitCode, `${harness} ${stage} ${args.join(" ")}: ${run.stderr.toString()}`).toBe(0);
      printed.push(stdout);
      const step = JSON.parse(stdout) as Step;
      if (step.kind !== "load-steering") return step;
      args = ["continue", step.receipt ?? ""];
    }
    throw new Error(`${harness} ${stage}: the rules parts did not reach the stage's step in 20 hops`);
  };
  const first = reach();
  const gaps = (first.consumes_absent ?? []).filter((row) => !row.expected);
  if (options.keepGap || gaps.length === 0) return { printed, step: first };
  for (const { path } of gaps) {
    mkdirSync(join(proj, path, ".."), { recursive: true });
    writeFileSync(join(proj, path), "# Done\n", "utf-8");
  }
  printed.length = 0;
  return { printed, step: reach() };
}

// The shipped methodology the step lists: the harness's own knowledge tree.
function methodology(step: Step, harnessDir: string): string[] {
  return (step.inline_context_paths ?? []).filter((path) => path.startsWith(`${harnessDir}/knowledge/`));
}

describe("t-deploy-tail-checks-before-methodology: the deploy tail checks whether it applies first", () => {
  for (const [harness, harnessDir] of HARNESSES) {
    test(`${harness}: Deployment Pipeline leaves its methodology until it has checked that it applies`, () => {
      const { printed, step } = deliver(harness, harnessDir, "deployment-pipeline");
      expect(step.kind, step.message).toBe("run-stage");
      const shipped = methodology(step, harnessDir);
      expect(shipped.some((path) => path.endsWith("/branching-strategies.md"))).toBe(true);
      expect(step.inline_context_after_check).toBe(shipped.length);
      expect(step.inline_context_paths?.slice(-shipped.length)).toEqual(shipped);
      expect(step.context_note).toContain(CHECK_FIRST);
      const limit = limitOf(harness, harnessDir);
      for (const out of printed) expect(Buffer.byteLength(out, "utf-8")).toBeLessThanOrEqual(limit);
    });
  }

  for (const stage of ["deployment-execution", "observability-setup"]) {
    test(`claude: ${stage} leaves its methodology until it has checked that it applies`, () => {
      const { printed, step } = deliver("claude", ".claude", stage);
      expect(step.kind, step.message).toBe("run-stage");
      expect(step.inline_context_after_check).toBe(methodology(step, ".claude").length);
      expect(step.context_note).toContain(CHECK_FIRST);
      const limit = limitOf("claude", ".claude");
      for (const out of printed) expect(Buffer.byteLength(out, "utf-8")).toBeLessThanOrEqual(limit);
    });
  }

  test("claude: Deployment Pipeline taken up after a park, with the person's words from it, still checks first", () => {
    // A park sits between two stages, so the stage the words come back to has not started its work.
    const { step } = deliver("claude", ".claude", "deployment-pipeline", {
      parkedWords: "Approve, and stop the workflow here for now.",
    });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.parked_reply).toBeDefined();
    expect(step.inline_context_after_check).toBe(methodology(step, ".claude").length);
    expect(step.context_note).toContain(CHECK_FIRST);
  });

  test("claude: the team's own knowledge is still read before the check", () => {
    const teamFile = "aidlc/spaces/default/knowledge/aidlc-pipeline-deploy-agent/release.md";
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { teamFile });
    expect(step.kind, step.message).toBe("run-stage");
    const paths = step.inline_context_paths ?? [];
    const shipped = methodology(step, ".claude");
    expect(paths.indexOf(teamFile)).toBeGreaterThanOrEqual(0);
    expect(paths.indexOf(teamFile)).toBeLessThan(paths.length - shipped.length);
    expect(step.inline_context_after_check).toBe(shipped.length);
    expect(step.context_note).toContain(paths.length - shipped.length === 1 ? "read the first file this step lists" : "read the first ");
    expect(step.context_note).toContain(CHECK_FIRST);
  });
});

describe("t-deploy-tail-checks-before-methodology: where the whole list is read first", () => {
  test("claude: another stage that may skip reads every listed file before its stage file", () => {
    const { step } = deliver("claude", ".claude", "incident-response");
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).not.toContain(CHECK_FIRST);
  });

  test("claude: Deployment Pipeline being revised went on already and reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { mark: "R" });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toContain("Before anything else, read the files this step lists");
  });

  test("claude: Deployment Pipeline back after the person answered its questions reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { answered: true });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toContain("Before anything else, read the files this step lists");
  });

  test("claude: Deployment Pipeline that has already written one of its files reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { written: "cd-config.md" });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toContain("Before anything else, read the files this step lists");
  });

  test("claude: Deployment Pipeline taken up again after it skipped reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { skippedBefore: true });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toContain("Before anything else, read the files this step lists");
  });

  test("claude: Deployment Pipeline missing an input it should have reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { keepGap: true });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inputs_note).toBeDefined();
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toContain("Before anything else, read the files this step lists");
  });

  test("claude: Deployment Pipeline made a stage that must run reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { execution: "ALWAYS" });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toContain("Before anything else, read the files this step lists");
  });

  test("claude: Deployment Pipeline's gate shown again carries no count", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", { mark: "?" });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).toBeUndefined();
  });

  test("claude: an isolated Deployment Pipeline run, which cannot report a skip, reads every listed file first", () => {
    const { step } = deliver("claude", ".claude", "deployment-pipeline", {
      args: ["next", "--stage", "deployment-pipeline", "--single", "--scope", "feature"],
    });
    expect(step.kind, step.message).toBe("run-stage");
    expect(step.inline_context_after_check).toBeUndefined();
    expect(step.context_note).not.toContain(CHECK_FIRST);
  });
});
