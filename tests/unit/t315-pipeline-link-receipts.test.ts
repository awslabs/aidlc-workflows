// covers: subcommand:aidlc-log:link, subcommand:aidlc-log:decision, subcommand:aidlc-log:answers, subcommand:aidlc-state:reuse-artifact, function:developerHandoffPaths, audit:PIPELINE_LINK_COMPLETED, function:codekbStoreIsCurrent, function:codekbSourceRoot, function:latestPipelineLinkArtifactMtime, function:pipelineLinkEvidence, function:currentPipelineLinkReceipts, function:pipelineLinks, function:singleStageAttemptIsOpen, function:checkPipelineLinkEvidence, function:pipelineLinkWayOn
//
// Pipeline links are durable, ordered completion evidence. The log tool owns
// each receipt; the engine and direct state transitions require the complete
// current-attempt chain before a pipeline stage can gate or complete.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  DEFAULT_SPACE,
  removeWorkspaceRecord,
  runOrchestrateNext,
  seedAidlcMemory,
  seededAuditDir,
  seededAuditShard,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  auditBlockField,
  codekbRepoName,
  codekbStoreIsCurrent,
  codekbScopeFingerprint,
  currentPipelineLinkReceipts,
  latestPipelineLinkArtifactMtime,
  pipelineLinkEvidence,
  readAllAuditShards,
  readAuditShardEvents,
  singleStageAttemptIsOpen,
  supportAgentsAtOpenGate,
  toPosix,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const LOG = join(AIDLC_SRC, "tools", "aidlc-log.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const NATIVE_ORCH = join(
  import.meta.dir,
  "../../dist-release/claude/.claude/tools/aidlc-orchestrate.ts",
);
const RE_STAGE = "reverse-engineering";
// The copy tree's link command, as it prints it.
const COPY_LINK = withCopyLaunchOptions("bun .claude/tools/aidlc-log.ts link");
const LEAD = "aidlc-developer-agent";
const FINAL = "aidlc-architect-agent";
const PRODUCES = [
  "business-overview",
  "architecture",
  "code-structure",
  "api-documentation",
  "component-inventory",
  "technology-stack",
  "dependencies",
  "code-quality-assessment",
  "reverse-engineering-timestamp",
];

const projects: string[] = [];
afterEach(() => {
  while (projects.length > 0) cleanupTestProject(projects.pop());
});

function pipelineProject(): string {
  const proj = createTestProject();
  projects.push(proj);
  seedAidlcMemory(proj);
  seedStateFile(proj, "state-brownfield-init-done.md");
  // The fixture scope ships collaborators off, which would collapse the
  // reverse-engineering pipeline to the developer lead alone and drop the
  // architect link this suite verifies — including isolated single runs, which
  // inherit this main-workflow scope. Pin the scope to enterprise (the one
  // collaborators-on scope) so both links exist on every path.
  const statePath = seededStateFile(proj);
  writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(/^- \*\*Scope\*\*: .*/m, "- **Scope**: enterprise"));
  return proj;
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AIDLC_SKIP_ARTIFACT_GUARD;
  delete env.AIDLC_DISABLE_ENSEMBLE_EVIDENCE;
  return env;
}

function runLog(
  proj: string,
  link: string,
  repo?: string,
  single = false,
  writeHandoff = true,
): { rc: number; out: string } {
  const args = [
    LOG,
    "link",
    "--stage",
    RE_STAGE,
    "--link",
    link,
    "--project-dir",
    proj,
  ];
  if (repo) args.splice(args.length - 2, 0, "--repo", repo);
  if (single) args.splice(args.length - 2, 0, "--single");
  if (link === LEAD) {
    const artifact = developerHandoffPath(proj, repo);
    if (writeHandoff) writeDeveloperHandoff(proj, repo);
    args.splice(
      args.length - 2,
      0,
      "--artifact",
      relative(proj, artifact),
    );
  }
  const result = spawnSync(BUN, args, {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: childEnv(),
  });
  return {
    rc: result.status ?? -1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function developerHandoffPath(proj: string, repo?: string): string {
  return join(
    dirname(seededStateFile(proj)),
    "inception",
    RE_STAGE,
    repo ? `developer-scan-${repo}.md` : "developer-scan.md",
  );
}

// The `record` rows a step owes for `links`, as the engine prints them.
function owed(
  proj: string,
  links: string[],
  options: { repo?: string; single?: boolean; invocation?: string } = {},
): Array<{ link: string; repo?: string; command: string }> {
  const invocation = options.invocation ?? COPY_LINK;
  return links.map((link) => ({
    link,
    ...(options.repo ? { repo: options.repo } : {}),
    command: `${invocation} --stage ${RE_STAGE} --link ${link}` +
      (link === LEAD ? ` --artifact ${toPosix(relative(proj, developerHandoffPath(proj, options.repo)))}` : "") +
      (options.repo ? ` --repo ${options.repo}` : "") +
      (options.single ? " --single" : ""),
  }));
}

function writeDeveloperHandoff(proj: string, repo?: string): void {
  const path = developerHandoffPath(proj, repo);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    "## Developer Code Scan Results\n\n### Scan Coverage\n\n- src/\n\n## Handoff Summary\n\nCurrent attempt.\n",
    "utf-8",
  );
}

function state(
  proj: string,
  args: string[],
  evidenceDisabled = false,
): { rc: number; out: string } {
  const env = childEnv();
  env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS = "1";
  env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD = "1";
  if (evidenceDisabled) env.AIDLC_DISABLE_ENSEMBLE_EVIDENCE = "1";
  const result = spawnSync(
    BUN,
    [STATE, ...args, "--project-dir", proj],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
  return {
    rc: result.status ?? -1,
    out: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function report(
  proj: string,
  args: string[],
  orchestrator = ORCH,
): { rc: number; out: string; directive: Record<string, unknown> | null } {
  const result = spawnSync(
    BUN,
    [orchestrator, "report", ...args, "--project-dir", proj],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: childEnv() },
  );
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  let directive: Record<string, unknown> | null = null;
  try {
    directive = JSON.parse((result.stdout ?? "").trim()) as Record<
      string,
      unknown
    >;
  } catch {
    // Keep the process output for the assertion that follows.
  }
  return { rc: result.status ?? -1, out, directive };
}

function writeAllCodekbArtifacts(proj: string, repo = basename(proj)): void {
  const dir = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", repo);
  mkdirSync(dir, { recursive: true });
  for (const name of PRODUCES) {
    writeFileSync(join(dir, `${name}.md`), `# ${name}\n`);
  }
}

function writeCurrentCodekbStore(
  proj: string,
  registeredRepo?: string,
): { repo: string; source: string; store: string; codekb: string } {
  const repo = registeredRepo ?? basename(proj);
  const sourceRoot = registeredRepo ? join(proj, registeredRepo) : proj;
  mkdirSync(join(sourceRoot, "src"), { recursive: true });
  const init = spawnSync("git", ["init", "-q"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: sourceRoot,
    encoding: "utf-8",
  });
  if (init.status !== 0) {
    throw new Error(`git init failed: ${init.stderr}`);
  }
  const source = join(sourceRoot, "src", "app.ts");
  writeFileSync(source, "export const current = true;\n", "utf-8");
  const fingerprint = codekbScopeFingerprint(
    sourceRoot,
    ["src"],
    registeredRepo ? [] : ["aidlc"],
  );
  if (!fingerprint) throw new Error("could not mint CodeKB scope fingerprint");

  writeAllCodekbArtifacts(proj, repo);
  const codekb = join(
    proj,
    "aidlc",
    "spaces",
    DEFAULT_SPACE,
    "codekb",
    repo,
  );
  writeFileSync(
    join(codekb, "reverse-engineering-timestamp.md"),
    `# Reverse Engineering Timestamp

## Scope of Analysis

\`\`\`yaml
scope_version: 1
kind: partial
intent: fixture
fingerprint: ${fingerprint}
analyzed:
  paths:
    - src
  components: []
shallow:
  paths: []
\`\`\`
`,
    "utf-8",
  );
  return {
    repo,
    source,
    store: `aidlc/spaces/${DEFAULT_SPACE}/codekb/${repo}/`,
    codekb,
  };
}

function rewriteIntentRepos(proj: string, repos: string[]): void {
  const registry = join(
    proj,
    "aidlc",
    "spaces",
    DEFAULT_SPACE,
    "intents",
    "intents.json",
  );
  const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<
    Record<string, unknown>
  >;
  rows[0].repos = repos;
  writeFileSync(registry, `${JSON.stringify(rows, null, 2)}\n`);
}

function auditBlock(
  event: string,
  timestamp: string,
  fields: Record<string, string>,
): string {
  return [
    `## ${event}`,
    `**Timestamp**: ${timestamp}`,
    `**Event**: ${event}`,
    ...Object.entries(fields).map(([key, value]) => `**${key}**: ${value}`),
    "",
    "---",
    "",
  ].join("\n");
}

describe("t315 pipeline link receipts", () => {
  test("emits the ordered tool-owned receipt fields", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);

    const lead = runLog(proj, LEAD);
    expect(lead.rc).toBe(0);
    expect(lead.out).toContain('"emitted":"PIPELINE_LINK_COMPLETED"');
    const final = runLog(proj, FINAL);
    expect(final.rc).toBe(0);

    const audit = readAllAuditShards(proj);
    expect(audit).toContain("**Event**: PIPELINE_LINK_COMPLETED");
    expect(audit).toContain(`**Link**: ${LEAD}`);
    expect(audit).toContain("**Position**: 1/2");
    expect(audit).toContain("**Artifact Path**:");
    expect(audit).toMatch(/\*\*Artifact SHA256\*\*: sha256:[0-9a-f]{64}/);
    expect(audit).toContain("**Artifact Mtime Ms**:");
    expect(audit).toContain(`**Link**: ${FINAL}`);
    expect(audit).toContain("**Position**: 2/2");
  });

  test("refuses an out-of-order final link; a repeated link lands with no second receipt", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);

    const early = runLog(proj, FINAL);
    expect(early.rc).not.toBe(0);
    expect(early.out).toContain("out of order");

    expect(runLog(proj, LEAD).rc).toBe(0);
    const repeated = runLog(proj, LEAD, undefined, false, false);
    expect(repeated.rc, repeated.out).toBe(0);
    expect(repeated.out).toContain('"already_recorded":true');
    expect(currentPipelineLinkReceipts(proj, RE_STAGE)).toHaveLength(1);
  });

  test("a later STAGE_STARTED resets the receipt chain", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);

    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    const staleFinal = runLog(proj, FINAL);
    expect(staleFinal.rc).not.toBe(0);
    expect(staleFinal.out).toContain("out of order");
    expect(runLog(proj, LEAD).rc).toBe(0);
  });

  test("gate rejection and stage jumps reset the main receipt chain", () => {
    const boundaries: Array<{
      event: string;
      fields: Record<string, string>;
    }> = [
      {
        event: "GATE_REJECTED",
        fields: { Stage: RE_STAGE, Feedback: "Re-run the analysis" },
      },
      {
        event: "STAGE_JUMPED",
        fields: { Source: "requirements-analysis", Target: RE_STAGE },
      },
    ];
    for (const boundary of boundaries) {
      const proj = pipelineProject();
      appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
      expect(runLog(proj, LEAD).rc).toBe(0);
      expect(runLog(proj, FINAL).rc).toBe(0);

      appendAuditEntry(boundary.event, boundary.fields, proj);
      const evidence = pipelineLinkEvidence(proj, {
        slug: RE_STAGE,
        lead_agent: LEAD,
        support_agents: [FINAL],
      });
      expect(evidence.receipts).toEqual([]);
      expect(runLog(proj, FINAL).out).toContain("out of order");
    }
  });

  for (const [evidenceFile, boundaryFile] of [
    ["aaaa-evidence.md", "zzzz-boundary.md"],
    ["zzzz-evidence.md", "aaaa-boundary.md"],
  ]) {
    test(`same-second cross-shard boundaries invalidate receipts and reuse (${evidenceFile})`, () => {
      const proj = pipelineProject();
      rewriteIntentRepos(proj, ["repo-a", "repo-b"]);
      const auditDir = seededAuditDir(proj);
      mkdirSync(auditDir, { recursive: true });
      const prior = "2026-08-25T19:59:59Z";
      const tied = "2026-08-25T20:00:00Z";
      writeFileSync(
        join(auditDir, evidenceFile),
        [
          "# AI-DLC Audit Log\n",
          auditBlock("STAGE_STARTED", prior, {
            Stage: RE_STAGE,
            Agent: LEAD,
          }),
          auditBlock("ARTIFACT_REUSED", tied, {
            Stage: RE_STAGE,
            Decision: "keep",
            Artifacts: `aidlc/spaces/${DEFAULT_SPACE}/codekb/repo-a/`,
            Repo: "repo-a",
          }),
          auditBlock("PIPELINE_LINK_COMPLETED", tied, {
            Stage: RE_STAGE,
            Link: LEAD,
            Position: "1/2",
            Repo: "repo-b",
          }),
          auditBlock("PIPELINE_LINK_COMPLETED", tied, {
            Stage: RE_STAGE,
            Link: FINAL,
            Position: "2/2",
            Repo: "repo-b",
          }),
        ].join(""),
        "utf-8",
      );
      writeFileSync(
        join(auditDir, boundaryFile),
        [
          "# AI-DLC Audit Log\n",
          auditBlock("GATE_REJECTED", tied, {
            Stage: RE_STAGE,
            Feedback: "Revise every repository",
          }),
        ].join(""),
        "utf-8",
      );

      expect(currentPipelineLinkReceipts(proj, RE_STAGE)).toEqual([]);
      const evidence = pipelineLinkEvidence(proj, {
        slug: RE_STAGE,
        lead_agent: LEAD,
        support_agents: [FINAL],
      });
      expect(evidence.receipts).toEqual([]);
      expect(evidence.reusedRepos).toEqual([]);
      expect(evidence.missing).toEqual([
        { link: LEAD, repo: "repo-a" },
        { link: FINAL, repo: "repo-a" },
        { link: LEAD, repo: "repo-b" },
        { link: FINAL, repo: "repo-b" },
      ]);
    });
  }

  for (const [startedFile, completedFile] of [
    ["aaaa-started.md", "zzzz-completed.md"],
    ["zzzz-started.md", "aaaa-completed.md"],
  ]) {
    test(`same-second cross-shard isolated lifecycle is not considered open (${startedFile})`, () => {
      const proj = pipelineProject();
      const auditDir = seededAuditDir(proj);
      mkdirSync(auditDir, { recursive: true });
      const tied = "2026-08-25T20:00:00Z";
      const workflow = `single-stage:${RE_STAGE}`;
      writeFileSync(
        join(auditDir, startedFile),
        [
          "# AI-DLC Audit Log\n",
          auditBlock("STAGE_STARTED", tied, {
            Stage: RE_STAGE,
            Agent: LEAD,
            Workflow: workflow,
          }),
        ].join(""),
        "utf-8",
      );
      writeFileSync(
        join(auditDir, completedFile),
        [
          "# AI-DLC Audit Log\n",
          auditBlock("STAGE_COMPLETED", tied, {
            Stage: RE_STAGE,
            Details: "Ambiguous completion",
            Workflow: workflow,
          }),
        ].join(""),
        "utf-8",
      );

      expect(singleStageAttemptIsOpen(proj, RE_STAGE)).toBe(false);
    });
  }

  for (const [higherMtimeFile, lowerMtimeFile] of [
    ["aaaa-higher-mtime.md", "zzzz-lower-mtime.md"],
    ["zzzz-higher-mtime.md", "aaaa-lower-mtime.md"],
  ]) {
    test(`prior artifact mtime uses the cross-shard maximum across attempts (${higherMtimeFile})`, () => {
      const proj = pipelineProject();
      const auditDir = seededAuditDir(proj);
      mkdirSync(auditDir, { recursive: true });
      const prior = "2026-08-25T19:59:59Z";
      const current = "2026-08-25T20:00:00Z";
      const receipt = (mtime: string) =>
        auditBlock("PIPELINE_LINK_COMPLETED", prior, {
          Stage: RE_STAGE,
          Link: LEAD,
          Position: "1/2",
          "Artifact Mtime Ms": mtime,
        });
      writeFileSync(
        join(auditDir, higherMtimeFile),
        `# AI-DLC Audit Log\n${receipt("200")}`,
        "utf-8",
      );
      writeFileSync(
        join(auditDir, lowerMtimeFile),
        `# AI-DLC Audit Log\n${receipt("100")}`,
        "utf-8",
      );
      writeFileSync(
        join(auditDir, "current-attempt.md"),
        [
          "# AI-DLC Audit Log\n",
          auditBlock("STAGE_STARTED", current, {
            Stage: RE_STAGE,
            Agent: LEAD,
          }),
        ].join(""),
        "utf-8",
      );

      expect(
        latestPipelineLinkArtifactMtime(proj, RE_STAGE, LEAD, null),
      ).toBe(200);
    });
  }

  test("rejection cannot mint a fresh developer receipt from the stale handoff", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);

    appendAuditEntry(
      "GATE_REJECTED",
      { Stage: RE_STAGE, Feedback: "Rescan" },
      proj,
    );
    const stale = runLog(proj, LEAD, undefined, false, false);
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toMatch(
      /not written in the current stage attempt|not rewritten after its prior pipeline receipt/,
    );

    expect(runLog(proj, LEAD).rc).toBe(0);
  });

  test.each(["source", "native"] as const)(
    "a targeted CodeKB revision needs fresh pipeline work after rejection (t139, %s)",
    (transport) => {
      const proj = pipelineProject();
      const orchestrator = transport === "native" ? NATIVE_ORCH : ORCH;
      const nextCommand = transport === "native"
        ? "aidlc engine orchestrate next"
        : withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
      const linkCommand = transport === "native"
        ? "aidlc engine log link"
        : COPY_LINK;
      const feedback = "Add a Persistence Design (Target State) section to architecture.md.";
      writeAllCodekbArtifacts(proj);
      expect(state(proj, ["checkbox", `${RE_STAGE}=in-progress`]).rc).toBe(0);
      appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
      expect(runLog(proj, LEAD).rc).toBe(0);
      expect(runLog(proj, FINAL).rc).toBe(0);
      expect(report(proj, ["--stage", RE_STAGE, "--result", "awaiting-approval"], orchestrator).directive?.kind).toBe("print");

      const rejected = report(proj, [
        "--stage", RE_STAGE, "--result", "rejected",
        "--user-input", "Request Changes", "--reason", feedback,
      ], orchestrator);
      expect(rejected.directive?.kind).toBe("print");
      expect(rejected.directive?.message).toContain(nextCommand);
      expect(rejected.directive?.message).toContain("dispatch every missing link");

      // Replay the live failure: the conductor edits only the final artifact,
      // then tries to re-certify the developer's pre-rejection handoff.
      appendFileSync(
        join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", basename(proj), "architecture.md"),
        "\n## Persistence Design (Target State)\n\nHydrate on mount; persist on change.\n",
      );
      const revisedTooEarly = report(proj, ["--stage", RE_STAGE, "--result", "revised"], orchestrator);
      expect(revisedTooEarly.directive?.kind).toBe("error");
      expect(revisedTooEarly.out).toContain("pipeline handoffs have not been recorded");
      expect(revisedTooEarly.out).toContain("dispatch the missing pipeline links");
      expect(revisedTooEarly.directive?.message).toContain(nextCommand);
      expect(revisedTooEarly.directive?.message).toContain(linkCommand);
      expect(revisedTooEarly.out).not.toContain("AIDLC_DISABLE_ENSEMBLE_EVIDENCE=1");
      const staleDeveloper = runLog(proj, LEAD, undefined, false, false);
      expect(staleDeveloper.rc).not.toBe(0);
      expect(staleDeveloper.out).toMatch(
        /not written in the current stage attempt|not rewritten after its prior pipeline receipt/,
      );
      expect(runLog(proj, FINAL).out).toContain("out of order");

      const next = runOrchestrateNext(orchestrator, proj, [], { env: childEnv() });
      expect(next.directive?.kind).toBe("run-stage");
      expect(next.directive?.pipeline).toEqual({
        links: [LEAD, FINAL],
        completed: [],
        record: owed(proj, [LEAD, FINAL], { invocation: linkCommand }),
      });
      // Simulate fresh developer work and its architect successor, retaining
      // the real logger's current-attempt, file-identity and ordering checks.
      expect(runLog(proj, LEAD).rc).toBe(0);
      expect(runLog(proj, FINAL).rc).toBe(0);
      expect(report(proj, ["--stage", RE_STAGE, "--result", "revised"], orchestrator).directive?.kind).toBe("print");
      expect(report(proj, [
        "--stage", RE_STAGE, "--result", "approved", "--user-input", "Approve",
      ], orchestrator).directive?.kind).toBe("done");
      expect(readFileSync(seededStateFile(proj), "utf8")).toContain("- **Revision Count**: 1");
    },
  );

  // A question box's pick of Request Changes alone at a pipeline stage's gate
  // is not yet a change request: the step asks what should change and ends the
  // turn, and the rejection is then recorded with the pick and their words.
  test("a question box pick of Request Changes alone at a pipeline gate is not recorded yet; the words they then type are", () => {
    const proj = pipelineProject();
    writeAllCodekbArtifacts(proj);
    expect(state(proj, ["checkbox", `${RE_STAGE}=in-progress`]).rc).toBe(0);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    expect(report(proj, ["--stage", RE_STAGE, "--result", "awaiting-approval"]).directive?.kind).toBe("print");
    const session = "t315-change-words";
    const env: NodeJS.ProcessEnv = {
      ...childEnv(), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_SESSION_OVERRIDE: session, AIDLC_UNATTENDED: "0",
    };
    delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
    const run = (args: string[], input?: string) => {
      const result = spawnSync(BUN, args, {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env,
        ...(input === undefined ? {} : { input }),
      });
      return { rc: result.status ?? -1, stdout: result.stdout ?? "", out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
    };
    const hook = (payload: Record<string, unknown>) => {
      const turn = run([join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"],
        JSON.stringify({ session_id: session, ...payload }));
      expect(turn.rc, turn.out).toBe(0);
    };
    const says = (prompt: string) => hook({ hook_event_name: "UserPromptSubmit", prompt });
    const question = "Reverse Engineering is ready. How would you like to proceed?";
    const picks = (answer: string) => hook({
      hook_event_name: "PostToolUse", tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question, options: [{ label: "Approve" }, { label: "Request Changes" }] }] },
      tool_response: { answers: { [question]: answer } },
    });
    const reject = () => {
      const r = run([ORCH, "report", "--stage", RE_STAGE, "--result", "rejected", "--user-input", "Request Changes",
        "--project-dir", proj]);
      return JSON.parse(r.stdout.trim()) as { kind?: string; message?: string; ends_turn?: boolean };
    };
    const rejections = () => readAuditShardEvents(proj).filter((row) => row.event === "GATE_REJECTED");
    picks("Request Changes");
    const step = reject();
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain('Ask "What should change?", end the turn, and pass their answer.');
    expect(step.ends_turn).toBe(true);
    expect(rejections()).toHaveLength(0);
    const feedback = "Add a Persistence Design (Target State) section to architecture.md.";
    says(feedback);
    const recorded = reject();
    expect(recorded.kind, JSON.stringify(recorded)).toBe("print");
    expect(recorded.message).toContain("dispatch every missing link");
    // What they described is never asked again.
    expect(recorded.message).not.toContain("What should change?");
    expect(recorded.ends_turn).not.toBe(true);
    expect(rejections()).toHaveLength(1);
    expect(auditBlockField(rejections()[0].block, "Feedback")).toBe(`Request Changes\\n${feedback}`);
  });

  test("developer handoffs reject symlinks when minting and verifying receipts", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    const handoff = developerHandoffPath(proj);
    const external = join(proj, "outside-developer-scan.md");
    mkdirSync(dirname(handoff), { recursive: true });
    writeFileSync(external, "External scan.\n");
    symlinkSync(external, handoff);

    const refused = runLog(proj, LEAD, undefined, false, false);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("no symlink path components");

    unlinkSync(handoff);
    writeDeveloperHandoff(proj);
    expect(runLog(proj, LEAD, undefined, false, false).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    const receiptMtime = statSync(handoff).mtimeMs;
    const receiptBytes = readFileSync(handoff);
    unlinkSync(handoff);
    writeFileSync(external, receiptBytes);
    const matchedTime = new Date(receiptMtime);
    utimesSync(external, matchedTime, matchedTime);
    symlinkSync(external, handoff);

    const evidence = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    });
    expect(evidence.receipts).toEqual([]);
    expect(evidence.completed).toEqual([]);

    const parentProj = pipelineProject();
    appendAuditEntry(
      "STAGE_STARTED",
      { Stage: RE_STAGE, Agent: LEAD },
      parentProj,
    );
    const parentHandoff = developerHandoffPath(parentProj);
    const externalDir = join(parentProj, "outside-reverse-engineering");
    mkdirSync(externalDir, { recursive: true });
    writeFileSync(
      join(externalDir, "developer-scan.md"),
      "External parent redirect.\n",
    );
    mkdirSync(dirname(dirname(parentHandoff)), { recursive: true });
    rmSync(dirname(parentHandoff), { recursive: true, force: true });
    symlinkSync(externalDir, dirname(parentHandoff), "dir");

    const parentRefused = runLog(
      parentProj,
      LEAD,
      undefined,
      false,
      false,
    );
    expect(parentRefused.rc).not.toBe(0);
    expect(parentRefused.out).toContain("no symlink path components");
  });

  test("post-receipt handoff edits invalidate the whole downstream chain", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(
      latestPipelineLinkArtifactMtime(
        proj,
        RE_STAGE,
        LEAD,
        null,
      ),
    ).toBe(statSync(developerHandoffPath(proj)).mtimeMs);
    expect(runLog(proj, FINAL).rc).toBe(0);

    const handoff = developerHandoffPath(proj);
    const receiptMtime = statSync(handoff).mtimeMs;
    appendFileSync(handoff, "\nPost-receipt edit.\n");
    const evidence = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    });
    expect(evidence.receipts).toEqual([]);
    expect(evidence.completed).toEqual([]);
    expect(evidence.missing).toEqual([
      { link: LEAD, repo: null },
      { link: FINAL, repo: null },
    ]);

    writeFileSync(handoff, "## Developer Code Scan Results\n\nA rescan.\n", "utf-8");
    const rewrittenAt = new Date(receiptMtime + 1_000);
    utimesSync(handoff, rewrittenAt, rewrittenAt);
    expect(pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    }).receipts).toEqual([]);

    expect(runLog(proj, LEAD, undefined, false, false).rc).toBe(0);
    expect(pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    }).completed).toEqual([LEAD]);
    expect(runLog(proj, FINAL).rc).toBe(0);
    expect(pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    }).completed).toEqual([LEAD, FINAL]);
  });

  // A clone, a plain copy or a branch switch rewrites the handoff's file time
  // and nothing else: under strict the scan the developer did still stands.
  test("under Guard Policy strict, a copy that changes only the handoff's file time keeps both links", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    const node = { slug: RE_STAGE, lead_agent: LEAD, support_agents: [FINAL] };

    const handoff = developerHandoffPath(proj);
    const later = new Date(statSync(handoff).mtimeMs + 60_000);
    utimesSync(handoff, later, later);
    expect(pipelineLinkEvidence(proj, node).completed).toEqual([LEAD, FINAL]);
    const wholeSeconds = new Date(Math.floor(statSync(handoff).mtimeMs / 1_000) * 1_000 - 1_000);
    utimesSync(handoff, wholeSeconds, wholeSeconds);
    expect(pipelineLinkEvidence(proj, node).completed).toEqual([LEAD, FINAL]);

    const copy = mkdtempSync(join(tmpdir(), "aidlc-t315-copy-"));
    projects.push(copy);
    cpSync(proj, copy, { recursive: true });
    // A clone writes the file anew; a copy on Windows keeps its time, so the
    // copy is given the time a clone would.
    const cloned = new Date(statSync(handoff).mtimeMs + 120_000);
    utimesSync(developerHandoffPath(copy), cloned, cloned);
    expect(pipelineLinkEvidence(copy, node).completed).toEqual([LEAD, FINAL]);

    appendFileSync(handoff, "\nPost-receipt edit.\n");
    expect(pipelineLinkEvidence(proj, node).completed).toEqual([]);
  });

  // Git for Windows checks committed text out with CRLF line endings, and a
  // checkout elsewhere with LF: the handoff's text is the same, so its links
  // stand whichever way it was written when they were recorded.
  test("under Guard Policy strict, a checkout that changes only the handoff's line endings keeps both links", () => {
    const node = { slug: RE_STAGE, lead_agent: LEAD, support_agents: [FINAL] };
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    const handoff = developerHandoffPath(proj);
    const text = readFileSync(handoff, "utf-8");
    writeFileSync(handoff, text.replace(/\n/g, "\r\n"), "utf-8");
    expect(pipelineLinkEvidence(proj, node).completed).toEqual([LEAD, FINAL]);
    appendFileSync(handoff, "\r\nPost-receipt edit.\r\n");
    expect(pipelineLinkEvidence(proj, node).completed).toEqual([]);

    const windows = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, windows);
    const written = developerHandoffPath(windows);
    mkdirSync(dirname(written), { recursive: true });
    writeFileSync(written, text.replace(/\n/g, "\r\n"), "utf-8");
    expect(runLog(windows, LEAD, undefined, false, false).rc).toBe(0);
    expect(runLog(windows, FINAL).rc).toBe(0);
    writeFileSync(written, text, "utf-8");
    expect(pipelineLinkEvidence(windows, node).completed).toEqual([LEAD, FINAL]);
  });

  // A link recorded before line endings were read as LF holds the raw bytes'
  // digest: on the checkout that wrote it, it still stands.
  test("under Guard Policy strict, a link recorded over CRLF bytes before line endings were read as LF still stands", () => {
    const node = { slug: RE_STAGE, lead_agent: LEAD, support_agents: [FINAL] };
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    const handoff = developerHandoffPath(proj);
    mkdirSync(dirname(handoff), { recursive: true });
    writeFileSync(handoff, "## Developer Code Scan Results\r\n\r\nWritten on Windows.\r\n", "utf-8");
    process.env.AIDLC_TEST_RAW_LINE_ENDINGS = "1";
    try {
      expect(runLog(proj, LEAD, undefined, false, false).rc).toBe(0);
    } finally {
      delete process.env.AIDLC_TEST_RAW_LINE_ENDINGS;
    }
    expect(runLog(proj, FINAL).rc).toBe(0);
    expect(pipelineLinkEvidence(proj, node).completed).toEqual([LEAD, FINAL]);
  });

  // Under Guard Policy relaxed or off, a targeted fix after Request Changes, or
  // a handoff edited, copied or cloned, keeps the scan the agents already did.
  function offPipelineProject(): string {
    const proj = pipelineProject();
    const statePath = seededStateFile(proj);
    const content = readFileSync(statePath, "utf-8");
    const line = "- **Guard Policy**: off (from scope enterprise)";
    writeFileSync(
      statePath,
      /^- \*\*(Change Control|Guard Policy)\*\*: .*/m.test(content)
        ? content.replace(/^- \*\*(Change Control|Guard Policy)\*\*: .*/m, line)
        : content.replace(/^(- \*\*Scope\*\*: .*)$/m, `$1\n${line}`),
    );
    return proj;
  }
  const RE_NODE = { slug: RE_STAGE, lead_agent: LEAD, support_agents: [FINAL] };

  test("under Guard Policy off, Request Changes keeps the earlier scan's handoffs", () => {
    const proj = offPipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    appendAuditEntry("GATE_REJECTED", { Stage: RE_STAGE, Feedback: "rename module X in the architecture doc" }, proj);
    expect(pipelineLinkEvidence(proj, RE_NODE).completed).toEqual([LEAD, FINAL]);
  });

  test("under Guard Policy off, an edited handoff keeps its link", () => {
    const proj = offPipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    appendFileSync(developerHandoffPath(proj), "\nThe person's own note.\n");
    expect(pipelineLinkEvidence(proj, RE_NODE).completed).toEqual([LEAD, FINAL]);
  });

  test("gate-start and approve refuse conductor-written artifacts without the final receipt", () => {
    const proj = pipelineProject();
    writeAllCodekbArtifacts(proj);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);

    // The engine's refusal for the same missing link names the conductor's step.
    const engine = report(proj, ["--stage", RE_STAGE, "--result", "awaiting-approval"]);
    expect(engine.directive?.kind).toBe("error");
    const engineMessage = String(engine.directive?.message ?? "");
    const wayOn = engineMessage.slice(engineMessage.indexOf("Re-run `"));
    expect(wayOn).toStartWith("Re-run `");

    const gate = state(proj, ["gate-start", RE_STAGE]);
    expect(gate.rc).not.toBe(0);
    expect(gate.out).toContain("pipeline handoffs have not been recorded");
    expect(gate.out).toContain(FINAL);
    // The state tool's floor gives the same way on, and never the person's switch.
    const refusalLine = gate.out.split("\n").find((line) => line.startsWith("{\"error\""));
    const gateMessage = String(
      (JSON.parse(refusalLine ?? "{}") as { error?: string }).error ?? "",
    ).split("\n", 1)[0];
    expect(gateMessage).toEndWith(`. ${wayOn}`);
    expect(gate.out).not.toContain("AIDLC_DISABLE_ENSEMBLE_EVIDENCE");

    expect(state(proj, ["gate-start", RE_STAGE], true).rc).toBe(0);
    const approve = state(
      proj,
      ["approve", RE_STAGE, "--user-input", "Approve"],
    );
    expect(approve.rc).not.toBe(0);
    expect(approve.out).toContain("pipeline handoffs have not been recorded");
    expect(approve.out).not.toContain("AIDLC_DISABLE_ENSEMBLE_EVIDENCE");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(
      `- [?] ${RE_STAGE}`,
    );
  });

  // The way on for a missing handoff is the agent's own: dispatch the link and
  // record it. No review can record it (this stage has no reviewer), and at an
  // open gate `next` comes last, since it only shows the gate once the links
  // are in.
  test("a missing handoff hands the agent its links as its own work, at gate-start and at the open gate", () => {
    const proj = pipelineProject();
    writeAllCodekbArtifacts(proj);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    const ownWork = (out: string) => {
      const line = out.split("\n").find((entry) => entry.startsWith("{\"error\""));
      const [sentence, ask] = String((JSON.parse(line ?? "{}") as { error?: string }).error ?? "").split("\n");
      return { sentence, ask: JSON.parse(ask ?? "{}") as Record<string, unknown> };
    };

    const gate = state(proj, ["gate-start", RE_STAGE]);
    expect(gate.rc).not.toBe(0);
    const floor = ownWork(gate.out);
    expect(floor.ask.agent_work, gate.out).toBe(true);
    expect(floor.ask.remedies).toEqual([{
      op: "dispatch-pipeline-links",
      action: floor.sentence,
      requiresHuman: false,
      executableNow: true,
      interaction: "external-work",
    }]);
    expect(floor.sentence).toContain(`for the current run: ${FINAL}. Re-run \``);

    expect(state(proj, ["gate-start", RE_STAGE], true).rc).toBe(0);
    const atGate = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(atGate.directive?.kind, atGate.out).toBe("ask");
    expect(atGate.directive?.agent_work).toBe(true);
    const remedies = atGate.directive?.remedies as { op: string; action: string }[];
    expect(remedies.map((remedy) => remedy.op)).toEqual(["dispatch-pipeline-links"]);
    const action = remedies[0].action;
    expect(action).toContain(`for the current run: ${FINAL}. Dispatch the missing pipeline links`);
    const record = action.indexOf(`\`${owed(proj, [FINAL])[0].command}\``);
    const showGate = action.indexOf("orchestrate.ts next`, which shows the gate again.");
    expect(record).toBeGreaterThan(0);
    expect(showGate).toBeGreaterThan(record);
    expect(action).not.toContain("AIDLC_DISABLE_ENSEMBLE_EVIDENCE");

    // Doing it brings the gate back.
    expect(runLog(proj, FINAL).rc).toBe(0);
    const shown = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(shown.directive?.kind, shown.out).toBe("run-stage");
    expect(shown.directive?.stage).toBe(RE_STAGE);
    expect(shown.directive?.gate).toBe(true);
  });

  // The person approves at the open gate and a handoff is missing: their
  // approval stands, so once the link is recorded the same approval applies it
  // and they are never asked again.
  for (const via of ["report", "state approve"] as const) {
    test(`an approval at the open gate lands once the missing link is recorded (${via})`, () => {
      const proj = pipelineProject();
      writeAllCodekbArtifacts(proj);
      appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
      expect(runLog(proj, LEAD).rc).toBe(0);
      expect(state(proj, ["gate-start", RE_STAGE], true).rc).toBe(0);
      const env: NodeJS.ProcessEnv = { ...childEnv(), CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj };
      delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
      const run = (args: string[], input?: string) => {
        const result = spawnSync(BUN, args, {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          encoding: "utf-8",
          cwd: proj,
          env: via === "state approve" ? { ...env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" } : env,
          ...(input === undefined ? {} : { input }),
        });
        return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
      };
      const turn = run([join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"],
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t315-approve", prompt: "Approve" }));
      expect(turn.rc, turn.out).toBe(0);
      const approve = via === "report"
        ? [ORCH, "report", "--stage", RE_STAGE, "--result", "approved", "--user-input", "Approve", "--project-dir", proj]
        : [STATE, "approve", RE_STAGE, "--user-input", "Approve", "--project-dir", proj];

      const refused = run(approve);
      // The engine's refusal is the agent's next step (a print), never an error
      // that ends the turn with the person's approval left unapplied.
      if (via === "report") expect(refused.out).toContain('"kind":"print"');
      expect(refused.out).toContain(`for the current run: ${FINAL}. Dispatch the missing pipeline links`);
      expect(refused.out).not.toContain("Re-run `");
      expect(refused.out).not.toContain("which shows the gate again");
      expect(refused.out).toContain(via === "report"
        ? `then run \`${withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts report --stage reverse-engineering --result approved")}`
        : "then run the same approve command again");
      expect(refused.out).toContain("the person's approval stands, so they are not asked again");

      expect(runLog(proj, FINAL).rc).toBe(0);
      const again = run(approve);
      expect(again.rc, again.out).toBe(0);
      expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [x] ${RE_STAGE}`);
      expect(readAllAuditShards(proj).split("**Event**: GATE_APPROVED").length - 1).toBe(1);
    });
  }

  test("run-stage resumes with the current-attempt completed link list", () => {
    const proj = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);

    const result = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(result.status).toBe(0);
    expect(result.directive?.kind).toBe("run-stage");
    expect(result.directive?.stage).toBe(RE_STAGE);
    expect(result.directive?.pipeline).toEqual({
      links: [LEAD, FINAL],
      completed: [LEAD],
      record: owed(proj, [FINAL]),
    });
  });

  // A live run on a one-folder project passed the folder's own name as --repo
  // to every Reverse Engineering command, the name codekb-path gives its store.
  // The codekb commands took it, the receipt refused it, and the agent renamed
  // the developer's handoff to recover. The root's name now means the root.
  test("the project root's own name works as --repo, and its handoff may carry that name", () => {
    const proj = pipelineProject();
    const root = codekbRepoName(proj);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    for (const args of [
      ["codekb-scope-diff", "--repo", root],
      ["codekb-snapshot", "--repo", root, "--paths", "./", "--json"],
    ]) {
      const run = spawnSync(BUN, [UTILITY, ...args, "--project-dir", proj], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: childEnv(),
      });
      expect(run.status, `${args[0]}: ${run.stdout}${run.stderr}`).toBe(0);
    }
    const lead = runLog(proj, LEAD, root);
    expect(lead.rc, lead.out).toBe(0);
    expect(lead.out).not.toContain('"repo"');
    const final = runLog(proj, FINAL, root);
    expect(final.rc, final.out).toBe(0);
    const audit = readAllAuditShards(proj);
    expect(audit).toContain(`developer-scan-${root}.md`);
    expect(audit).not.toContain("**Repo**:");
    expect(pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    }).completed).toEqual([LEAD, FINAL]);

    // The same handoff name with --repo left off.
    const other = pipelineProject();
    const otherRoot = codekbRepoName(other);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, other);
    writeDeveloperHandoff(other, otherRoot);
    const bare = spawnSync(BUN, [
      LOG, "link", "--stage", RE_STAGE, "--link", LEAD,
      "--artifact", relative(other, developerHandoffPath(other, otherRoot)),
      "--project-dir", other,
    ], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: childEnv(),
    });
    expect(bare.status, `${bare.stdout}${bare.stderr}`).toBe(0);

    const third = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, third);
    const wrong = runLog(third, LEAD, "another-repo");
    expect(wrong.rc).not.toBe(0);
    expect(wrong.out).toContain("omit --repo");
  });

  // A project folder that holds a folder of its own name (a Python package
  // named after its project) is still one repo: its knowledge base describes
  // the whole project root, so a change outside that folder makes it stale.
  test("with no registered repo, the store describes the project root even beside a same-named folder", () => {
    const proj = pipelineProject();
    const current = writeCurrentCodekbStore(proj);
    const child = join(proj, current.repo, "src");
    mkdirSync(child, { recursive: true });
    writeFileSync(join(child, "app.ts"), "export const current = true;\n", "utf-8");
    expect(codekbStoreIsCurrent(proj, current.repo)).toBe(true);
    writeFileSync(current.source, "export const current = false;\n", "utf-8");
    expect(codekbStoreIsCurrent(proj, current.repo)).toBe(false);
    expect(codekbStoreIsCurrent(proj)).toBe(false);

    expect(runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "bugfix", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    ).directive?.kind).toBe("run-stage");
    const reused = state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      current.store,
      "--repo",
      current.repo,
      "--single",
    ]);
    expect(reused.rc).not.toBe(0);
    expect(reused.out).toContain("not CURRENT");
  });

  test("multi-repo intents enforce one ordered chain per repo", () => {
    const proj = pipelineProject();
    rewriteIntentRepos(proj, ["repo-a", "repo-b"]);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);

    const missingRepo = runLog(proj, LEAD);
    expect(missingRepo.rc).not.toBe(0);
    expect(missingRepo.out).toContain("pass --repo <repo>");

    expect(runLog(proj, LEAD, "repo-a").rc).toBe(0);
    expect(runLog(proj, FINAL, "repo-a").rc).toBe(0);
    const earlyB = runLog(proj, FINAL, "repo-b");
    expect(earlyB.rc).not.toBe(0);
    expect(earlyB.out).toContain("out of order");
    expect(runLog(proj, LEAD, "repo-b").rc).toBe(0);
    expect(runLog(proj, FINAL, "repo-b").rc).toBe(0);

    const audit = readAllAuditShards(proj);
    expect(audit).toContain("**Repo**: repo-a");
    expect(audit).toContain("**Repo**: repo-b");
  });

  test("a reused repo is exempt while the scanned repo still requires its full chain", () => {
    const proj = pipelineProject();
    const repos = ["repo-a", "repo-b"];
    rewriteIntentRepos(proj, repos);
    writeAllCodekbArtifacts(proj, "repo-a");
    writeAllCodekbArtifacts(proj, "repo-b");
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);

    const reused = state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      `aidlc/spaces/${DEFAULT_SPACE}/codekb/repo-a/`,
      "--repo",
      "repo-a",
    ]);
    expect(reused.rc).toBe(0);
    expect(reused.out).toContain('"repo":"repo-a"');
    expect(runLog(proj, LEAD, "repo-b").rc).toBe(0);
    expect(runLog(proj, FINAL, "repo-b").rc).toBe(0);

    const evidence = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    });
    expect(evidence.reusedRepos).toEqual(["repo-a"]);
    expect(evidence.missing).toEqual([]);
    expect(evidence.completed).toEqual([
      `repo-a:${LEAD}`,
      `repo-a:${FINAL}`,
      `repo-b:${LEAD}`,
      `repo-b:${FINAL}`,
    ]);

    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.pipeline).toEqual({
      links: [LEAD, FINAL],
      completed: evidence.completed,
      record: [],
    });
    expect(state(proj, ["gate-start", RE_STAGE]).rc).toBe(0);
  });

  test("modify and redo decisions never grant a repo reuse exemption", () => {
    const proj = pipelineProject();
    const repos = ["repo-a", "repo-b"];
    rewriteIntentRepos(proj, repos);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);

    for (const decision of ["modify", "redo"]) {
      expect(state(proj, [
        "reuse-artifact",
        RE_STAGE,
        "--decision",
        decision,
        "--artifacts",
        `aidlc/spaces/${DEFAULT_SPACE}/codekb/repo-a/`,
        "--repo",
        "repo-a",
      ]).rc).toBe(0);
    }

    const evidence = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    });
    expect(evidence.reusedRepos).toEqual([]);
    expect(evidence.missing).toContainEqual({ link: LEAD, repo: "repo-a" });
    expect(evidence.missing).toContainEqual({ link: FINAL, repo: "repo-a" });
  });

  test("--single first-run lifecycle starts before receipts and stays isolated from the main chain", () => {
    const proj = pipelineProject();
    const directReport = report(proj, [
      "--single",
      "--stage",
      RE_STAGE,
      "--result",
      "completed",
    ]);
    expect(directReport.directive?.kind).toBe("error");
    expect(directReport.out).toContain("no open single-stage");

    const first = runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    );
    expect(first.status).toBe(0);
    expect(first.directive?.kind).toBe("run-stage");
    expect(first.directive?.single).toBe(true);
    expect(first.directive?.pipeline).toEqual({
      links: [LEAD, FINAL],
      completed: [],
      record: owed(proj, [LEAD, FINAL], { single: true }),
    });

    expect(runLog(proj, LEAD, undefined, true).rc).toBe(0);
    expect(runLog(proj, FINAL, undefined, true).rc).toBe(0);
    const resumed = runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    );
    expect(
      resumed.directive?.kind,
      JSON.stringify(resumed.directive),
    ).toBe("run-stage");
    expect(resumed.directive?.pipeline).toEqual({
      links: [LEAD, FINAL],
      completed: [LEAD, FINAL],
      record: [],
    });
    // The close names the code knowledge base in one plain line, and only
    // when every store the run covers matches the code.
    writeCurrentCodekbStore(proj);
    const completed = report(proj, [
      "--single",
      "--stage",
      RE_STAGE,
      "--result",
      "completed",
    ]);
    expect(completed.directive?.kind).toBe("done");
    expect(completed.directive?.narration).toBe("The code knowledge base now matches the code.");

    const mainBefore = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    });
    expect(mainBefore.receipts).toEqual([]);
    expect(mainBefore.missing).toEqual([
      { link: LEAD, repo: null },
      { link: FINAL, repo: null },
    ]);

    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    const audit = readAllAuditShards(proj);
    expect(audit).toContain(`**Workflow**: single-stage:${RE_STAGE}`);
    const singleLifecycle = audit
      .split("\n---\n")
      .filter((block) =>
        block.includes(`**Workflow**: single-stage:${RE_STAGE}`)
      );
    expect(
      singleLifecycle.filter((block) =>
        block.includes("**Event**: STAGE_STARTED")
      ),
    ).toHaveLength(1);
    expect(
      singleLifecycle.filter((block) =>
        block.includes("**Event**: STAGE_COMPLETED")
      ),
    ).toHaveLength(1);
  });

  test("exactly one registered repo stays qualified through isolated routing and receipts", () => {
    const proj = pipelineProject();
    rewriteIntentRepos(proj, ["repo-a"]);

    const first = runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    );
    expect(first.directive?.pipeline).toEqual({
      links: [LEAD, FINAL],
      completed: [],
      record: owed(proj, [LEAD, FINAL], { repo: "repo-a", single: true }),
    });
    expect(
      (first.directive?.produces as string[]).every((path) =>
        path.startsWith(
          `aidlc/spaces/${DEFAULT_SPACE}/codekb/repo-a/`,
        )
      ),
    ).toBe(true);

    const unqualified = runLog(proj, LEAD, undefined, true);
    expect(unqualified.rc).not.toBe(0);
    expect(unqualified.out).toContain("pass --repo <repo>");
    expect(runLog(proj, LEAD, "repo-a", true).rc).toBe(0);
    expect(runLog(proj, FINAL, "repo-a", true).rc).toBe(0);

    const resumed = runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    );
    expect(
      resumed.directive?.kind,
      JSON.stringify(resumed.directive),
    ).toBe("run-stage");
    expect(resumed.directive?.pipeline).toEqual({
      links: [LEAD, FINAL],
      completed: [`repo-a:${LEAD}`, `repo-a:${FINAL}`],
      record: [],
    });
    writeAllCodekbArtifacts(proj, "repo-a");
    expect(report(proj, [
      "--single",
      "--stage",
      RE_STAGE,
      "--result",
      "completed",
    ]).directive?.kind).toBe("done");

    const evidence = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    }, { singleRun: true });
    expect(evidence.repos).toEqual(["repo-a"]);
    expect(evidence.missing).toEqual([]);
    const audit = readAllAuditShards(proj);
    expect(audit).toContain("developer-scan-repo-a.md");
    expect(audit).toContain("**Repo**: repo-a");
  });

  test("isolated all-reuse records fresh authority and refuses a stale next attempt", () => {
    const proj = pipelineProject();
    const current = writeCurrentCodekbStore(proj);
    expect(codekbStoreIsCurrent(proj)).toBe(true);
    expect(runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    ).directive?.kind).toBe("run-stage");

    const reused = state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      current.store,
      "--single",
    ]);
    expect(reused.rc, reused.out).toBe(0);
    expect(reused.out).toContain('"single":true');
    const evidence = pipelineLinkEvidence(proj, {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    }, { singleRun: true });
    expect(evidence.reusedRepos).toEqual([]);
    expect(evidence.completed).toEqual([LEAD, FINAL]);
    expect(evidence.missing).toEqual([]);
    expect(report(proj, [
      "--single",
      "--stage",
      RE_STAGE,
      "--result",
      "completed",
    ]).directive?.kind).toBe("done");
    const lateReuse = state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      current.store,
      "--single",
    ]);
    expect(lateReuse.rc).not.toBe(0);
    expect(lateReuse.out).toContain("run next");

    expect(runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    ).directive?.kind).toBe("run-stage");
    expect(singleStageAttemptIsOpen(proj, RE_STAGE)).toBe(true);
    appendFileSync(current.source, "export const changed = true;\n");
    expect(codekbStoreIsCurrent(proj)).toBe(false);
    const stale = state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      current.store,
      "--single",
    ]);
    expect(stale.rc).not.toBe(0);
    expect(stale.out).toContain("is not CURRENT");
  });

  test("isolated mixed reuse accepts fresh reused repos and links only scanned repos", () => {
    const proj = pipelineProject();
    rewriteIntentRepos(proj, ["repo-a", "repo-b"]);
    const reusedRepo = writeCurrentCodekbStore(proj, "repo-a");
    writeCurrentCodekbStore(proj, "repo-b");
    expect(runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    ).directive?.kind).toBe("run-stage");

    expect(state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      reusedRepo.store,
      "--repo",
      "repo-a",
      "--single",
    ]).rc).toBe(0);
    expect(runLog(proj, LEAD, "repo-b", true).rc).toBe(0);
    expect(runLog(proj, FINAL, "repo-b", true).rc).toBe(0);

    const stage = {
      slug: RE_STAGE,
      lead_agent: LEAD,
      support_agents: [FINAL],
    };
    expect(pipelineLinkEvidence(proj, stage, {
      singleRun: true,
    }).completed).toEqual([
      `repo-a:${LEAD}`,
      `repo-a:${FINAL}`,
      `repo-b:${LEAD}`,
      `repo-b:${FINAL}`,
    ]);

    appendFileSync(reusedRepo.source, "export const changed = true;\n");
    expect(pipelineLinkEvidence(proj, stage, {
      singleRun: true,
    }).missing).toEqual([
      { link: LEAD, repo: "repo-a" },
      { link: FINAL, repo: "repo-a" },
    ]);
    const staleReport = report(proj, [
      "--single",
      "--stage",
      RE_STAGE,
      "--result",
      "completed",
    ]);
    expect(staleReport.directive?.kind).toBe("error");
    expect(staleReport.out).toContain(`repo-a:${LEAD}`);
  });

  test("isolated all-reuse refuses missing, redirected, and invalid required artifacts", () => {
    const cases = [
      {
        artifact: "architecture",
        mutate: (path: string) => rmSync(path),
      },
      {
        artifact: "dependencies",
        mutate: (path: string, current: ReturnType<typeof writeCurrentCodekbStore>) => {
          rmSync(path);
          linkSync(current.source, path);
        },
      },
      {
        artifact: "component-inventory",
        mutate: (path: string) => {
          rmSync(path);
          mkdirSync(path);
        },
      },
    ];

    for (const item of cases) {
      const proj = pipelineProject();
      const current = writeCurrentCodekbStore(proj);
      expect(runOrchestrateNext(
        ORCH,
        proj,
        ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
        { env: childEnv() },
      ).directive?.kind).toBe("run-stage");
      const stateBefore = readFileSync(seededStateFile(proj), "utf-8");
      item.mutate(join(current.codekb, `${item.artifact}.md`), current);

      const refused = state(proj, [
        "reuse-artifact",
        RE_STAGE,
        "--decision",
        "keep",
        "--artifacts",
        current.store,
        "--single",
      ]);
      expect(refused.rc).not.toBe(0);
      expect(refused.out).toContain("artifact set is incomplete or invalid");
      expect(readAllAuditShards(proj)).not.toContain(
        "**Event**: ARTIFACT_REUSED",
      );
      expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(stateBefore);

      appendAuditEntry("ARTIFACT_REUSED", {
        Stage: RE_STAGE,
        Decision: "keep",
        Artifacts: current.store,
        Workflow: `single-stage:${RE_STAGE}`,
      }, proj);
      const forged = report(proj, [
        "--single",
        "--stage",
        RE_STAGE,
        "--result",
        "completed",
      ]);
      expect(forged.directive?.kind).toBe("error");
      expect(forged.out).toContain("required CodeKB artifacts");
      expect(forged.out).toContain(`${item.artifact}.md`);
      expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(stateBefore);
    }
  });

  test("isolated mixed reuse rejects an incomplete reused repo and incomplete scanned repo", () => {
    const proj = pipelineProject();
    rewriteIntentRepos(proj, ["repo-a", "repo-b"]);
    const repoA = writeCurrentCodekbStore(proj, "repo-a");
    const repoB = writeCurrentCodekbStore(proj, "repo-b");
    expect(runOrchestrateNext(
      ORCH,
      proj,
      ["--scope", "enterprise", "--stage", RE_STAGE, "--single"],
      { env: childEnv() },
    ).directive?.kind).toBe("run-stage");
    const stateBefore = readFileSync(seededStateFile(proj), "utf-8");

    const missingReused = join(repoA.codekb, "architecture.md");
    rmSync(missingReused);
    const refused = state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      repoA.store,
      "--repo",
      "repo-a",
      "--single",
    ]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("architecture.md");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(stateBefore);
    writeFileSync(missingReused, "# architecture\n", "utf-8");
    expect(state(proj, [
      "reuse-artifact",
      RE_STAGE,
      "--decision",
      "keep",
      "--artifacts",
      repoA.store,
      "--repo",
      "repo-a",
      "--single",
    ]).rc).toBe(0);
    expect(runLog(proj, LEAD, "repo-b", true).rc).toBe(0);
    expect(runLog(proj, FINAL, "repo-b", true).rc).toBe(0);

    rmSync(join(repoB.codekb, "dependencies.md"));
    const incompleteScan = report(proj, [
      "--single",
      "--stage",
      RE_STAGE,
      "--result",
      "completed",
    ]);
    expect(incompleteScan.directive?.kind).toBe("error");
    expect(incompleteScan.out).toContain("required CodeKB artifacts");
    expect(incompleteScan.out).toContain(
      "aidlc/spaces/default/codekb/repo-b/dependencies.md",
    );
    expect(readFileSync(seededStateFile(proj), "utf-8")).toBe(stateBefore);
  });

});

// The person approves a stage and asks for the specialists in the same reply.
// The agent runs the setter first (the skill's own order), and the finished
// stage is held to the switch it ran under: the approval stands and the switch
// applies from the next stage. The mirror (a full run approved after the switch
// turns off at the gate) stands the same way, and a gate the person closes with
// Request Changes runs the revision under the new setting.
describe("t315 an approval given with the collaborators switch stands", () => {
  const PRACTICES_SUPPORTS = [
    "aidlc-quality-agent",
    "aidlc-developer-agent",
    "aidlc-devsecops-agent",
  ];
  const APPROVE_WORDS = "Approve, and bring the specialists in from here";

  // The enterprise fixture with the person's own switch, Practices Discovery as
  // the next stage (it declares three support agents), and no learnings or
  // summary question between the approval and that stage.
  function switchedProject(collaborators: "on" | "off"): string {
    const proj = pipelineProject();
    const statePath = seededStateFile(proj);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8")
        .replace(/^- \*\*Scope\*\*: enterprise$/m, `- **Scope**: enterprise\n- **Collaborators**: ${collaborators} (set by you)`)
        .replace(/^- \*\*Learnings\*\*: .*$/m, "- **Learnings**: off (set by you)")
        .replace(/^- \*\*Summary Confirmation\*\*: .*$/m, "- **Summary Confirmation**: off (set by you)")
        .replace(/^- \[S\] practices-discovery — SKIP \(bugfix scope\)$/m, "- [ ] practices-discovery — EXECUTE"),
    );
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    writeAllCodekbArtifacts(proj);
    return proj;
  }

  // The setter the agent runs for "bring the specialists in" or "lead agent
  // only from here" (`engine config set collaborators on|off`).
  function setCollaborators(proj: string, value: "on" | "off"): { rc: number; out: string } {
    const result = spawnSync(
      BUN,
      [UTILITY, "config-change", "--collaborators", value, "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: childEnv() },
    );
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  function rows(proj: string, event: string, stage = RE_STAGE): number {
    return readAllAuditShards(proj)
      .split(/^## /m)
      .filter((block) => block.includes(`**Event**: ${event}\n`) && block.includes(`**Stage**: ${stage}\n`))
      .length;
  }

  function openGate(proj: string): void {
    const gate = state(proj, ["gate-start", RE_STAGE]);
    expect(gate.rc, gate.out).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [?] ${RE_STAGE}`);
  }

  test("the setter first, then the approval: the approval stands and the specialists join from the next stage", () => {
    const proj = switchedProject("off");
    expect(runLog(proj, LEAD).rc).toBe(0);
    openGate(proj);

    const switched = setCollaborators(proj, "on");
    expect(switched.rc, switched.out).toBe(0);
    expect(readAllAuditShards(proj)).toContain("**Event**: CEREMONY_SET");

    const approve = report(proj, ["--stage", RE_STAGE, "--result", "approved", "--user-input", APPROVE_WORDS]);
    expect(approve.directive?.kind, approve.out).toBe("done");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [x] ${RE_STAGE}`);
    expect(rows(proj, "GATE_APPROVED")).toBe(1);
    expect(readAllAuditShards(proj)).toContain(`**User Input**: ${APPROVE_WORDS}`);
    expect(rows(proj, "STAGE_STARTED")).toBe(1);

    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    expect(next.directive?.stage).toBe("practices-discovery");
    expect(next.directive?.support_agents).toEqual(PRACTICES_SUPPORTS);
  });

  test("the mirror: a full run approved after the switch turns off at the gate", () => {
    const proj = switchedProject("on");
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    openGate(proj);

    expect(setCollaborators(proj, "off").rc).toBe(0);
    const approve = report(proj, ["--stage", RE_STAGE, "--result", "approved", "--user-input", "Approve, and the lead agent only from here"]);
    expect(approve.directive?.kind, approve.out).toBe("done");
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [x] ${RE_STAGE}`);
    expect(rows(proj, "GATE_APPROVED")).toBe(1);

    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    expect(next.directive?.stage).toBe("practices-discovery");
    expect(next.directive?.support_agents).toEqual([]);
  });

  test("a flip at the gate followed by Request Changes closes the gate: the revision runs with the specialists", () => {
    const proj = switchedProject("off");
    expect(runLog(proj, LEAD).rc).toBe(0);
    openGate(proj);
    expect(setCollaborators(proj, "on").rc).toBe(0);

    const reject = state(proj, ["reject", RE_STAGE, "--feedback=Cover the test folder too", "--user-input", "Request Changes"]);
    expect(reject.rc, reject.out).toBe(0);

    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    expect(next.directive?.stage).toBe(RE_STAGE);
    expect(next.directive?.support_agents).toEqual([FINAL]);
    expect((next.directive?.pipeline as { links: string[] }).links).toEqual([LEAD, FINAL]);
  });

  // The helper's contract: the anchor is the stage's last organic open gate row
  // in the current attempt, and the first collaborators flip after it decides.
  // A Recovered gate row, an Old that does not parse, or a closed gate fall
  // back to the current setting.
  test("the anchor is the last organic open gate row; Recovered rows, an unparseable Old, the kill switch and a closed gate fall back", () => {
    const stage = { slug: RE_STAGE, support_agents: [FINAL] };
    const stamp = (seconds: number): string =>
      new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const row = (proj: string, event: string, seconds: number, fields: Record<string, string>): void =>
      appendFileSync(seededAuditShard(proj), auditBlock(event, stamp(seconds), fields));
    const resolve = (proj: string): string[] =>
      supportAgentsAtOpenGate(proj, stage, "enterprise", readFileSync(seededStateFile(proj), "utf-8"));

    const flipped = switchedProject("on");
    row(flipped, "STAGE_AWAITING_APPROVAL", 10, { Stage: RE_STAGE });
    row(flipped, "CEREMONY_SET", 20, { Key: "collaborators", Old: "off", New: "on", Source: "you" });
    expect(resolve(flipped)).toEqual([]);
    // Request Changes closes the gate: the current setting applies again.
    row(flipped, "GATE_REJECTED", 30, { Stage: RE_STAGE, Feedback: "Look again" });
    expect(resolve(flipped)).toEqual([FINAL]);
    // The gate shown again is the new anchor; a flip after it decides again.
    row(flipped, "STAGE_AWAITING_APPROVAL", 40, { Stage: RE_STAGE });
    expect(resolve(flipped)).toEqual([FINAL]);
    row(flipped, "CEREMONY_SET", 50, { Key: "collaborators", Old: "off", New: "on", Source: "you" });
    expect(resolve(flipped)).toEqual([]);

    // A gate synthesized as Recovered is written after the check: no anchor.
    const recovered = switchedProject("on");
    row(recovered, "STAGE_AWAITING_APPROVAL", 10, { Stage: RE_STAGE, Recovered: "true" });
    row(recovered, "CEREMONY_SET", 20, { Key: "collaborators", Old: "off", New: "on", Source: "you" });
    expect(resolve(recovered)).toEqual([FINAL]);

    // An Old that does not parse falls back to the current setting.
    const odd = switchedProject("on");
    row(odd, "STAGE_AWAITING_APPROVAL", 10, { Stage: RE_STAGE });
    row(odd, "CEREMONY_SET", 20, { Key: "collaborators", Old: "whatever", New: "on", Source: "you" });
    expect(resolve(odd)).toEqual([FINAL]);

    const mirrored = switchedProject("off");
    row(mirrored, "STAGE_AWAITING_APPROVAL", 10, { Stage: RE_STAGE });
    row(mirrored, "CEREMONY_SET", 20, { Key: "collaborators", Old: "on", New: "off", Source: "you" });
    expect(resolve(mirrored)).toEqual([FINAL]);

    // With no handoff row to say what the stage ran with, the kill switch answers
    // the lead alone, whatever saved value a flip recorded as Old.
    const killed = switchedProject("off");
    row(killed, "STAGE_AWAITING_APPROVAL", 10, { Stage: RE_STAGE });
    row(killed, "CEREMONY_SET", 20, { Key: "collaborators", Old: "on", New: "off", Source: "you" });
    expect(
      supportAgentsAtOpenGate(killed, stage, "enterprise", readFileSync(seededStateFile(killed), "utf-8"), {
        ...process.env,
        AIDLC_DISABLE_COLLABORATORS: "1",
      }),
    ).toEqual([]);
  });

  test("the approval first, then the setter: the next stage carries the specialists", () => {
    const proj = switchedProject("off");
    expect(runLog(proj, LEAD).rc).toBe(0);
    openGate(proj);

    const approve = report(proj, ["--stage", RE_STAGE, "--result", "approved", "--user-input", "Approve"]);
    expect(approve.directive?.kind, approve.out).toBe("done");
    expect(setCollaborators(proj, "on").rc).toBe(0);

    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    expect(next.directive?.stage).toBe("practices-discovery");
    expect(next.directive?.support_agents).toEqual(PRACTICES_SUPPORTS);
  });

  // The switch kept in a settings file, or set as the variable, moves with no
  // audit row to say so (a clear, an edit, a pull, a restart), and the setter's
  // row then carries the piece of work's own value. The stage's own handoff rows
  // say what it ran with, so its approval stands whichever way the switch moved.
  describe("and the switch of a settings file or the variable moves at the open gate", () => {
    const SWITCH = "AIDLC_DISABLE_COLLABORATORS";
    const LOCAL = "aidlc.settings.local.json";
    const SHARED = "aidlc.settings.json";
    const BACK = "Approve, and bring the specialists back for this project";
    const AWAY = "From now on only the lead agent in this project, and I approve this stage";
    const homes: string[] = [];
    const saved = { CLAUDE_PROJECT_DIR: process.env.CLAUDE_PROJECT_DIR, AIDLC_PROJECT_DIR: process.env.AIDLC_PROJECT_DIR };
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      while (homes.length > 0) rmSync(homes.pop() as string, { recursive: true, force: true });
    });

    function writeSettings(proj: string, bypasses: string[], file = LOCAL): void {
      writeFileSync(
        join(proj, file),
        `${JSON.stringify({ schemaVersion: 1, flags: { schemaVersion: 1, bypasses } }, null, 2)}\n`,
      );
    }

    function withVariable<T>(run: () => T): T {
      const before = process.env[SWITCH];
      process.env[SWITCH] = "1";
      try {
        return run();
      } finally {
        if (before === undefined) delete process.env[SWITCH];
        else process.env[SWITCH] = before;
      }
    }

    // `aidlc config flags`, from the project's own copy of the harness, with a
    // machine folder of the test's own.
    function configFlags(proj: string, args: string[]): void {
      if (!existsSync(join(proj, ".claude"))) cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
      const home = mkdtempSync(join(tmpdir(), "t315-home-"));
      homes.push(home);
      const result = spawnSync(
        BUN,
        [join(proj, ".claude", "tools", "aidlc.ts"), "config", "flags", ...args, "--yes"],
        {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          encoding: "utf-8",
          cwd: proj,
          env: {
            ...childEnv(), HOME: home, USERPROFILE: home,
            AIDLC_INSTALL_ROOT: join(home, "machine"), AIDLC_BIN_DIR: join(home, "machine", "bin"),
          },
        },
      );
      expect(result.status, `${result.stdout ?? ""}${result.stderr ?? ""}`).toBe(0);
    }

    // A message of the person's, as the chat's own hook records it; its id. A
    // project with a settings file of its own is one whose hooks are expected.
    function says(proj: string, words: string): string {
      const hook = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        cwd: proj,
        env: childEnv(),
        input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "t315-switch", cwd: proj, prompt: words }),
      });
      expect(hook.status, `${hook.stdout ?? ""}${hook.stderr ?? ""}`).toBe(0);
      const turn = readAuditShardEvents(proj).filter((row) => row.event === "HUMAN_TURN").at(-1);
      const id = auditBlockField(turn?.block ?? "", "Message Id");
      expect(id).not.toBeNull();
      return id as string;
    }

    // The person asks for the specialists and the agent runs the setter for that
    // message, which takes the switch out of their own settings file.
    function bringBack(proj: string, words: string): string {
      const id = says(proj, words);
      const setter = spawnSync(
        BUN,
        [UTILITY, "config-change", "--collaborators", "on", "--message", id, "--project-dir", proj],
        {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj, env: childEnv(),
        },
      );
      expect(setter.status, `${setter.stdout ?? ""}${setter.stderr ?? ""}`).toBe(0);
      expect(readFileSync(join(proj, LOCAL), "utf-8")).not.toContain(SWITCH);
      return `${setter.stdout ?? ""}`;
    }

    // Reverse Engineering in the enterprise scope, its links recorded. The
    // engine runs from this project, as in a chat: a settings file is read there.
    function ran(links: string[], options: { repos?: string[]; line?: string } = {}): string {
      const proj = switchedProject("on");
      process.env.CLAUDE_PROJECT_DIR = proj;
      process.env.AIDLC_PROJECT_DIR = proj;
      const statePath = seededStateFile(proj);
      writeFileSync(
        statePath,
        readFileSync(statePath, "utf-8").replace(
          /^- \*\*Collaborators\*\*: .*$/m,
          `- **Collaborators**: ${options.line ?? "on (from scope enterprise)"}`,
        ),
      );
      if (options.repos) {
        rewriteIntentRepos(proj, options.repos);
        for (const repo of options.repos) writeAllCodekbArtifacts(proj, repo);
      }
      for (const repo of options.repos ?? [undefined]) {
        for (const link of links) {
          const recorded = runLog(proj, link, repo);
          expect(recorded.rc, recorded.out).toBe(0);
        }
      }
      return proj;
    }

    // The developer worked alone, the switch in the person's own file, and the
    // gate is open.
    function finishedAlone(options: { repos?: string[]; line?: string; file?: string } = {}): string {
      return withVariable(() => {
        const alone = ran([LEAD], options);
        openGate(alone);
        writeSettings(alone, [SWITCH], options.file);
        return alone;
      });
    }

    function finishedTogether(options: { repos?: string[] } = {}): string {
      const proj = ran([LEAD, FINAL], options);
      openGate(proj);
      return proj;
    }

    function documents(proj: string): Record<string, string> {
      const root = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb");
      const found: Record<string, string> = {};
      for (const repo of readdirSync(root)) {
        for (const name of readdirSync(join(root, repo))) {
          found[`${repo}/${name}`] = readFileSync(join(root, repo, name), "utf-8");
        }
      }
      return found;
    }

    const positions = (proj: string): Array<string | null> =>
      currentPipelineLinkReceipts(proj, RE_STAGE).map((receipt) => receipt.position);

    // The approval lands at once, for the message the person already sent or one
    // of its own: no handoff is asked for, nothing the person saw changes, and
    // the switch counts from the next stage.
    function approvalStands(proj: string, words: string, nextSupports: string[], alreadySaid = false): void {
      if (!alreadySaid) says(proj, words);
      const before = { documents: documents(proj), positions: positions(proj) };
      const approve = report(proj, ["--stage", RE_STAGE, "--result", "approved", "--user-input", words]);
      expect(approve.directive?.kind, approve.out).toBe("done");
      expect(readFileSync(seededStateFile(proj), "utf-8")).toContain(`- [x] ${RE_STAGE}`);
      expect(rows(proj, "GATE_APPROVED")).toBe(1);
      expect({ documents: documents(proj), positions: positions(proj) }).toEqual(before);

      const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
      expect(next.directive?.kind, next.out).toBe("run-stage");
      expect(next.directive?.stage).toBe("practices-discovery");
      expect(next.directive?.support_agents).toEqual(nextSupports);
    }

    // `next` shows the open gate again instead of asking for a handoff first. The
    // step is built for the switch as it stands, so beside gate_only it still
    // lists `listed` with its command, as it does for the piece of work's setting.
    function gateShownAgain(proj: string, listed: string): void {
      const shown = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
      expect(shown.directive?.kind, shown.out).toBe("run-stage");
      expect(shown.directive?.stage).toBe(RE_STAGE);
      expect(shown.directive?.gate_only).toBe(true);
      expect((shown.directive?.pipeline as { record: unknown[] }).record).toEqual(owed(proj, [listed]));
    }

    test("finished alone, brought back and approved in one message: the setter, then the approval stands", () => {
      const proj = finishedAlone();
      expect(positions(proj)).toEqual(["1/1"]);
      expect(bringBack(proj, BACK)).toContain("Collaborators are back on");
      approvalStands(proj, BACK, PRACTICES_SUPPORTS, true);
    });

    test("finished alone, brought back in one message and approved in the next: the gate is shown again as it was", () => {
      const proj = finishedAlone();
      bringBack(proj, "Bring the specialists back for this project");
      gateShownAgain(proj, FINAL);
      approvalStands(proj, "Approve", PRACTICES_SUPPORTS);
    });

    test("finished alone, brought back where the work already said on: the setter writes no row and the approval stands", () => {
      const proj = finishedAlone({ line: "on (set by you)" });
      bringBack(proj, BACK);
      expect(readAuditShardEvents(proj).filter((row) => row.event === "CEREMONY_SET")).toEqual([]);
      approvalStands(proj, BACK, PRACTICES_SUPPORTS, true);
    });

    test("finished alone, the switch cleared by its own command: the approval stands", () => {
      const proj = finishedAlone();
      configFlags(proj, ["--clear-bypass", SWITCH]);
      expect(readFileSync(join(proj, LOCAL), "utf-8")).not.toContain(SWITCH);
      approvalStands(proj, "Approve", PRACTICES_SUPPORTS);
    });

    test("finished alone, the shared file comes without the name by an edit or a pull: the approval stands", () => {
      const proj = finishedAlone({ file: SHARED });
      writeSettings(proj, [], SHARED);
      approvalStands(proj, "Approve", PRACTICES_SUPPORTS);
    });

    test("finished alone, the chat started again without the variable: the approval stands", () => {
      const proj = withVariable(() => {
        const alone = ran([LEAD]);
        openGate(alone);
        return alone;
      });
      approvalStands(proj, "Approve", PRACTICES_SUPPORTS);
    });

    test("finished alone in two repositories: the approval stands for both", () => {
      const proj = finishedAlone({ repos: ["repo-a", "repo-b"] });
      expect(positions(proj)).toEqual(["1/1", "1/1"]);
      bringBack(proj, BACK);
      approvalStands(proj, BACK, PRACTICES_SUPPORTS, true);
    });

    test("finished with the specialists, the switch recorded and the stage approved in one message: the approval stands", () => {
      const proj = finishedTogether();
      expect(positions(proj)).toEqual(["1/2", "2/2"]);
      says(proj, AWAY);
      configFlags(proj, ["--bypass", SWITCH]);
      expect(readFileSync(join(proj, LOCAL), "utf-8")).toContain(SWITCH);
      approvalStands(proj, AWAY, [], true);
    });

    test("finished with the specialists, the switch recorded in one message and approved in the next: the gate is shown again as it was", () => {
      const proj = finishedTogether();
      says(proj, "From now on only the lead agent in this project");
      writeSettings(proj, [SWITCH]);
      gateShownAgain(proj, LEAD);
      approvalStands(proj, "Approve", []);
    });

    test("finished with the specialists, a pull brings the shared file with the name: the approval stands", () => {
      const proj = finishedTogether();
      writeSettings(proj, [SWITCH], SHARED);
      approvalStands(proj, "Approve", []);
    });

    test("finished with the specialists, the chat started again with the variable: the approval stands", () => {
      const proj = finishedTogether();
      withVariable(() => approvalStands(proj, "Approve", []));
    });

    test("finished with the specialists in two repositories: the approval stands for both", () => {
      const proj = finishedTogether({ repos: ["repo-a", "repo-b"] });
      writeSettings(proj, [SWITCH]);
      approvalStands(proj, "Approve", []);
    });

    // A scan changed at the open gate under Guard Policy strict (the enterprise
    // scope's own): the developer's link runs again, numbered by the chain the
    // stage ran with and not by the switch.
    function rescan(proj: string): { rc: number; out: string } {
      const handoff = developerHandoffPath(proj);
      writeFileSync(handoff, `${readFileSync(handoff, "utf-8")}\nOne more file read.\n`);
      const later = new Date(statSync(handoff).mtimeMs + 2_000);
      utimesSync(handoff, later, later);
      return runLog(proj, LEAD, undefined, false, false);
    }

    test("a link run again at the open gate of a stage finished alone is still the only link", () => {
      const proj = finishedAlone();
      writeSettings(proj, []);
      const again = rescan(proj);
      expect(again.rc, again.out).toBe(0);
      expect(positions(proj)).toEqual(["1/1", "1/1"]);
      approvalStands(proj, "Approve", PRACTICES_SUPPORTS);
    });

    test("the architect's link is refused at the open gate of a stage finished alone", () => {
      const proj = finishedAlone();
      writeSettings(proj, []);
      const architect = runLog(proj, FINAL);
      expect(architect.rc).not.toBe(0);
      expect(architect.out).toContain(`is not in its declared lead/support chain (${LEAD}).`);
      expect(positions(proj)).toEqual(["1/1"]);
    });

    test("links run again at the open gate of a stage finished with the specialists keep both places", () => {
      const proj = finishedTogether();
      writeSettings(proj, [SWITCH]);
      const again = rescan(proj);
      expect(again.rc, again.out).toBe(0);
      const architect = runLog(proj, FINAL);
      expect(architect.rc, architect.out).toBe(0);
      expect(positions(proj)).toEqual(["1/2", "2/2", "1/2", "2/2"]);
      approvalStands(proj, "Approve", []);
    });

    // Under Guard Policy strict a changed scan is owed again with every link the
    // stage ran with, the switch recorded at the gate or not.
    for (const [when, bypasses] of [["no switch touched", null], ["the switch recorded at the gate", [SWITCH]]] as const) {
      test(`a scan changed at the open gate of a stage finished with the specialists owes both links (${when})`, () => {
        const proj = finishedTogether();
        says(proj, "Approve");
        if (bypasses !== null) writeSettings(proj, [...bypasses]);
        const handoff = developerHandoffPath(proj);
        writeFileSync(handoff, `${readFileSync(handoff, "utf-8")}\nOne more file read.\n`);
        const approve = report(proj, ["--stage", RE_STAGE, "--result", "approved", "--user-input", "Approve"]);
        expect(approve.directive?.kind, approve.out).toBe("print");
        expect(String(approve.directive?.message)).toContain(`for the current run: ${LEAD}, ${FINAL}.`);
        expect(rows(proj, "GATE_APPROVED")).toBe(0);
      });
    }

    test("before the gate is open the switch counts at once: the developer runs again as the only link", () => {
      const proj = ran([LEAD, FINAL]);
      says(proj, "From now on only the lead agent in this project");
      writeSettings(proj, [SWITCH]);
      const resumed = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
      expect(resumed.directive?.kind, resumed.out).toBe("run-stage");
      expect(resumed.directive?.pipeline).toEqual({
        links: [LEAD],
        completed: [],
        record: [expect.objectContaining({ link: LEAD })],
      });
      const gate = state(proj, ["gate-start", RE_STAGE]);
      expect(gate.rc).not.toBe(0);
      expect(gate.out).toContain(`for the current run: ${LEAD}.`);
    });

    test("Request Changes after the switch went closes the gate: the revision runs with the specialists", () => {
      const proj = finishedAlone();
      writeSettings(proj, []);
      says(proj, "Request Changes");
      const reject = state(proj, ["reject", RE_STAGE, "--feedback=Cover the test folder too", "--user-input", "Request Changes"]);
      expect(reject.rc, reject.out).toBe(0);
      const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
      expect(next.directive?.stage, next.out).toBe(RE_STAGE);
      expect((next.directive?.pipeline as { links: string[]; completed: string[] }).links).toEqual([LEAD, FINAL]);
      expect((next.directive?.pipeline as { links: string[]; completed: string[] }).completed).toEqual([]);
    });

    // The rule itself, over rows written by hand: `answers` is who the open gate
    // owes with the switch on (off) and without it (on).
    describe("the last handoff row of each repository before the gate", () => {
      const stage = { slug: RE_STAGE, support_agents: [FINAL] };
      const current = { off: [], on: [FINAL] };
      const alone = { Link: LEAD, Repo: "repo-a", Position: "1/1" };
      const both = [{ Link: LEAD, Repo: "repo-b", Position: "1/2" }, { Link: FINAL, Repo: "repo-b", Position: "2/2" }];
      function answers(links: Array<Record<string, string>>, recovered = false): { off: string[]; on: string[] } {
        const proj = switchedProject("on");
        const add = (event: string, seconds: number, fields: Record<string, string>): void =>
          appendFileSync(seededAuditShard(proj), auditBlock(
            event, new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"), { Stage: RE_STAGE, ...fields },
          ));
        links.forEach((fields, index) => {
          add("PIPELINE_LINK_COMPLETED", 10 + index, fields);
        });
        add("STAGE_AWAITING_APPROVAL", 30, recovered ? { Recovered: "true" } : {});
        const resolve = (): string[] =>
          supportAgentsAtOpenGate(proj, stage, "enterprise", readFileSync(seededStateFile(proj), "utf-8"));
        return { off: withVariable(resolve), on: resolve() };
      }

      test("says what the stage ran with, whatever the switch says", () => {
        expect(answers([alone])).toEqual({ off: [], on: [] });
        expect(answers(both)).toEqual({ off: [FINAL], on: [FINAL] });
        // The switch moved before the gate and the scan ran again: the last row counts.
        expect(answers([...both, { ...alone, Repo: "repo-b" }])).toEqual({ off: [], on: [] });
        expect(answers([{ ...alone, Repo: "repo-b" }, both[1]])).toEqual({ off: [FINAL], on: [FINAL] });
      });

      // No row (every repository kept by a re-use answer), a record from before
      // Position, repositories that disagree (one scanned under the other
      // setting and then kept), and a gate row written after the check.
      test("leaves the current setting where the rows do not say it", () => {
        expect(answers([])).toEqual(current);
        expect(answers([{ Link: LEAD }])).toEqual(current);
        expect(answers([{ Link: LEAD }, { Link: FINAL }])).toEqual(current);
        expect(answers([alone, ...both])).toEqual(current);
        expect(answers([...both, alone])).toEqual(current);
        expect(answers([alone], true)).toEqual(current);
        expect(answers(both, true)).toEqual(current);
      });
    });
  });
});

// The step hands the agent each link's exact command (`pipeline.record`), so
// the first call is right: the handoff path, the repo and `--single` come from
// the engine, not from placeholders. A link the engine already holds lands
// again without a second receipt, and the reply to Request Changes says what
// the engine holds under the run's Guard Policy (tf-re-link-command).
describe("t315 each link's exact command, and a held link lands again", () => {
  const FULL_NODE = { slug: RE_STAGE, lead_agent: LEAD, support_agents: [FINAL] };
  const parents: string[] = [];
  afterEach(() => {
    while (parents.length > 0) rmSync(parents.pop() as string, { recursive: true, force: true });
  });

  function withGuardPolicy(proj: string, policy: "strict" | "off"): string {
    const statePath = seededStateFile(proj);
    const content = readFileSync(statePath, "utf-8");
    const line = `- **Guard Policy**: ${policy} (set by you)`;
    writeFileSync(
      statePath,
      /^- \*\*(Change Control|Guard Policy)\*\*: .*/m.test(content)
        ? content.replace(/^- \*\*(Change Control|Guard Policy)\*\*: .*/m, line)
        : content.replace(/^(- \*\*Scope\*\*: .*)$/m, `$1\n${line}`),
    );
    return proj;
  }

  // A project in a folder whose path holds a space, with its own copy of the
  // harness, so a printed command runs exactly as printed from it.
  function spacedProject(scope: "enterprise" | null): string {
    const parent = mkdtempSync(join(tmpdir(), "aidlc t315 "));
    parents.push(parent);
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = parent;
    let proj: string;
    try {
      proj = createTestProject();
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    projects.push(proj);
    seedAidlcMemory(proj);
    seedStateFile(proj, "state-brownfield-init-done.md");
    if (scope !== null) {
      const statePath = seededStateFile(proj);
      writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(/^- \*\*Scope\*\*: .*/m, `- **Scope**: ${scope}`));
    }
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    return proj;
  }

  // The words of a printed command, quoted as quoteCommandArgument quotes them.
  function printedWords(printed: string): string[] {
    const words: string[] = [];
    let word: string | null = null;
    for (let index = 0; index < printed.length; index++) {
      const character = printed[index];
      if (/\s/.test(character)) {
        if (word !== null) words.push(word);
        word = null;
        continue;
      }
      word ??= "";
      if (character === "'") {
        for (index++; index < printed.length; index++) {
          if (printed[index] !== "'") word += printed[index];
          else if (process.platform === "win32" && printed[index + 1] === "'") word += printed[++index];
          else break;
        }
      } else {
        word += character;
      }
    }
    if (word !== null) words.push(word);
    return words;
  }

  function runPrinted(proj: string, printed: string): { rc: number; out: string } {
    const words = printedWords(printed);
    expect(words[0]).toBe("bun");
    const result = spawnSync(BUN, words.slice(1), {
      cwd: proj,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: childEnv(),
    });
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  function linkWithout(proj: string, args: string[]): { rc: number; out: string } {
    const result = spawnSync(BUN, [LOG, "link", "--stage", RE_STAGE, ...args, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: childEnv(),
    });
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  const handoffArg = (proj: string, repo?: string): string => toPosix(relative(proj, developerHandoffPath(proj, repo)));
  const linkCommand = (link: string, tail = ""): string =>
    `${COPY_LINK} --stage ${RE_STAGE} --link ${link}${tail}`;
  type Recorded = { link: string; repo?: string; command: string };
  const recordOf = (directive: Record<string, unknown> | null | undefined): Recorded[] =>
    ((directive?.pipeline as { record?: Recorded[] } | undefined)?.record) ?? [];

  test.each([
    ["lead-only", null],
    ["full roster", "enterprise"],
  ] as const)("%s: the step names each link's exact command, and running them as printed opens the gate", (_label, scope) => {
    const proj = spacedProject(scope);
    expect(proj).toContain(" ");
    writeAllCodekbArtifacts(proj);
    expect(state(proj, ["checkbox", `${RE_STAGE}=in-progress`]).rc).toBe(0);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    const expected = [
      { link: LEAD, command: linkCommand(LEAD, ` --artifact ${handoffArg(proj)}`) },
      ...(scope === null ? [] : [{ link: FINAL, command: linkCommand(FINAL) }]),
    ];
    expect(recordOf(next.directive)).toEqual(expected);
    if (scope === null) expect(linkWithout(proj, ["--link", FINAL]).out).toContain("not in its declared lead/support chain");

    writeDeveloperHandoff(proj);
    for (const { command } of expected) {
      const recorded = runPrinted(proj, command);
      expect(recorded.rc, recorded.out).toBe(0);
    }
    const gate = report(proj, ["--stage", RE_STAGE, "--result", "awaiting-approval"]);
    expect(gate.directive?.kind, gate.out).toBe("print");
  });

  test("two registered repos: one exact chain per repo, each command lands", () => {
    const proj = spacedProject("enterprise");
    rewriteIntentRepos(proj, ["repo-a", "repo-b"]);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    const record = recordOf(next.directive);
    expect(record).toEqual(["repo-a", "repo-b"].flatMap((repo) => [
      { link: LEAD, repo, command: linkCommand(LEAD, ` --artifact ${handoffArg(proj, repo)} --repo ${repo}`) },
      { link: FINAL, repo, command: linkCommand(FINAL, ` --repo ${repo}`) },
    ]));
    for (const repo of ["repo-a", "repo-b"]) writeDeveloperHandoff(proj, repo);
    for (const { command } of record) {
      const recorded = runPrinted(proj, command);
      expect(recorded.rc, recorded.out).toBe(0);
    }
    expect(pipelineLinkEvidence(proj, FULL_NODE).missing).toEqual([]);
  });

  test("an isolated run's commands carry --single and land in its own stream", () => {
    const proj = spacedProject("enterprise");
    const first = runOrchestrateNext(ORCH, proj, ["--scope", "enterprise", "--stage", RE_STAGE, "--single"], { env: childEnv() });
    expect(first.directive?.kind, first.out).toBe("run-stage");
    const record = recordOf(first.directive);
    expect(record).toEqual([
      { link: LEAD, command: linkCommand(LEAD, ` --artifact ${handoffArg(proj)} --single`) },
      { link: FINAL, command: linkCommand(FINAL, " --single") },
    ]);
    writeDeveloperHandoff(proj);
    for (const { command } of record) {
      const recorded = runPrinted(proj, command);
      expect(recorded.rc, recorded.out).toBe(0);
    }
    expect(pipelineLinkEvidence(proj, FULL_NODE, { singleRun: true }).missing).toEqual([]);
  });

  test.each(["strict", "off"] as const)("Guard Policy %s: a link already recorded this attempt lands again and adds no receipt", (policy) => {
    const proj = withGuardPolicy(pipelineProject(), policy);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    const before = currentPipelineLinkReceipts(proj, RE_STAGE).length;

    for (const again of [
      runLog(proj, LEAD, undefined, false, false),
      linkWithout(proj, ["--link", LEAD]),
      runLog(proj, FINAL),
    ]) {
      expect(again.rc, again.out).toBe(0);
      expect(again.out).toContain('"already_recorded":true');
    }
    expect(currentPipelineLinkReceipts(proj, RE_STAGE).length).toBe(before);

    const elsewhere = linkWithout(proj, ["--link", LEAD, "--artifact", "aidlc/elsewhere.md"]);
    expect(elsewhere.rc).not.toBe(0);
    expect(elsewhere.out).toContain("--artifact must resolve to");
  });

  test("the developer link without its handoff path is refused with the exact command, for the root and a registered repo", () => {
    const root = pipelineProject();
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, root);
    writeDeveloperHandoff(root);
    const bare = linkWithout(root, ["--link", LEAD]);
    expect(bare.rc).not.toBe(0);
    expect(bare.out).toContain(linkCommand(LEAD, ` --artifact ${handoffArg(root)}`));
    expect(runLog(root, LEAD, undefined, false, false).rc).toBe(0);

    const repo = pipelineProject();
    rewriteIntentRepos(repo, ["repo-a"]);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, repo);
    const bareRepo = linkWithout(repo, ["--link", LEAD, "--repo", "repo-a"]);
    expect(bareRepo.rc).not.toBe(0);
    expect(bareRepo.out).toContain(linkCommand(LEAD, ` --artifact ${handoffArg(repo, "repo-a")} --repo repo-a`));
  });

  function atGate(policy: "strict" | "off"): string {
    const proj = withGuardPolicy(pipelineProject(), policy);
    writeAllCodekbArtifacts(proj);
    expect(state(proj, ["checkbox", `${RE_STAGE}=in-progress`]).rc).toBe(0);
    appendAuditEntry("STAGE_STARTED", { Stage: RE_STAGE, Agent: LEAD }, proj);
    expect(runLog(proj, LEAD).rc).toBe(0);
    expect(runLog(proj, FINAL).rc).toBe(0);
    expect(report(proj, ["--stage", RE_STAGE, "--result", "awaiting-approval"]).directive?.kind).toBe("print");
    return proj;
  }

  function reject(proj: string): string {
    const rejected = report(proj, [
      "--stage", RE_STAGE, "--result", "rejected",
      "--user-input", "Request Changes", "--reason", "Add a Persistence Design section to architecture.md.",
    ]);
    expect(rejected.directive?.kind, rejected.out).toBe("print");
    return String(rejected.directive?.message ?? "");
  }

  test("Guard Policy off: Request Changes keeps the recorded links, the reply says so, and following it reaches the gate again", () => {
    const proj = atGate("off");
    const message = reject(proj);
    expect(message).toContain("The links already recorded still hold");
    expect(message).not.toContain("prior receipts no longer apply");

    const next = runOrchestrateNext(ORCH, proj, [], { env: childEnv() });
    expect(next.directive?.kind, next.out).toBe("run-stage");
    expect(recordOf(next.directive)).toEqual([]);
    // The architect makes the person's change and its link is recorded again.
    appendFileSync(
      join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", basename(proj), "architecture.md"),
      "\n## Persistence Design\n\nHydrate on mount.\n",
    );
    expect(runLog(proj, FINAL).out).toContain('"already_recorded":true');
    expect(report(proj, ["--stage", RE_STAGE, "--result", "revised"]).directive?.kind).toBe("print");
  });

  test("Guard Policy off with the developer's handoff gone: the reply keeps the off rule and names the command still to run", () => {
    const proj = atGate("off");
    unlinkSync(developerHandoffPath(proj));
    const message = reject(proj);
    expect(message).toContain("The links already recorded still hold");
    expect(message).toContain(linkCommand(LEAD, ` --artifact ${handoffArg(proj)}`));
  });

  test("Guard Policy strict: the reply starts a fresh chain and names each link's exact command, as the refusal before it does", () => {
    const proj = atGate("strict");
    const message = reject(proj);
    expect(message).toContain("The rejection starts a new pipeline attempt");
    expect(message).toContain(linkCommand(LEAD, ` --artifact ${handoffArg(proj)}`));
    expect(message).toContain(linkCommand(FINAL));
    const early = report(proj, ["--stage", RE_STAGE, "--result", "revised"]);
    expect(early.directive?.kind).toBe("error");
    expect(early.out).toContain(linkCommand(LEAD, ` --artifact ${handoffArg(proj)}`));
  });

  test("the stage file and the protocols hand no link-command template and say the strict rule as strict", () => {
    const read = (...parts: string[]): string => readFileSync(join(AIDLC_SRC, "aidlc-common", ...parts), "utf-8");
    const ensemble = read("protocols", "stage-protocol-ensemble.md");
    const stage = read("stages", "inception", "reverse-engineering.md");
    const collaborators = read("protocols", "stage-protocol-collaborators.md");
    for (const text of [ensemble, stage, collaborators]) {
      expect(text).not.toMatch(/aidlc-log\.ts link/);
      expect(text).toContain("directive.pipeline.record");
    }
    const rules = ensemble.split("\n").filter((line) => line.startsWith("**Pipeline receipt rule:**"));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toContain("directive.pipeline.record");
    const flat = (text: string): string => text.replace(/\s+/g, " ");
    expect(flat(stage)).toContain("Under Guard Policy strict, a rejection or resume cannot reuse an older file");
    expect(flat(read("protocols", "stage-protocol.md"))).toContain("Under Guard Policy strict, the developer must perform fresh analysis");
    expect(flat(ensemble)).toContain("a rejection under Guard Policy strict");
  });
});

// An isolated run in a project with no work: `next --single` records the
// run's start in the space's own record, so the links it prints, a reuse of
// the store and its completion land there too (#2953).
describe("t315 an isolated run in a project with no work", () => {
  const NO_WORK_RECORD = ["aidlc", "spaces", DEFAULT_SPACE, "intents"];

  function noWorkProject(): string {
    const proj = createTestProject();
    projects.push(proj);
    seedAidlcMemory(proj);
    removeWorkspaceRecord(proj);
    return proj;
  }

  function startIsolated(proj: string): Record<string, unknown> {
    const run = runOrchestrateNext(ORCH, proj, ["--scope", "enterprise", "--stage", RE_STAGE, "--single"], { env: childEnv() });
    expect(run.directive?.kind, JSON.stringify(run.directive)).toBe("run-stage");
    return run.directive as Record<string, unknown>;
  }

  // The words after `link` of a printed record command, run as the agent runs it.
  function runPrinted(proj: string, command: string): { rc: number; out: string } {
    const words = command.slice(command.indexOf(" link ") + 1).split(" ");
    const result = spawnSync(BUN, [LOG, ...words, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: childEnv(),
    });
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  // The agent's own reuse command: no test switch in its environment.
  function reuseStore(proj: string, store: string): { rc: number; out: string } {
    const result = spawnSync(
      BUN,
      [STATE, "reuse-artifact", RE_STAGE, "--decision", "keep", "--artifacts", store, "--single", "--project-dir", proj],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: childEnv() },
    );
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  function finish(proj: string): Record<string, unknown> | null {
    return report(proj, ["--single", "--stage", RE_STAGE, "--result", "completed"]).directive;
  }

  function shards(proj: string): Record<string, string> {
    const dir = join(proj, ...NO_WORK_RECORD, "audit");
    if (!existsSync(dir)) return {};
    return Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf-8")]));
  }

  function leavesNoWork(proj: string): void {
    expect(existsSync(join(proj, ...NO_WORK_RECORD, "aidlc-state.md"))).toBe(false);
    expect(existsSync(join(proj, ...NO_WORK_RECORD, "intents.json"))).toBe(false);
  }

  test("the first scan: the links the run prints record beside its start and the run finishes", () => {
    const proj = noWorkProject();
    const directive = startIsolated(proj);
    const record = (directive.pipeline as { record: Array<{ link: string; command: string }> }).record;
    expect(record.map((row) => row.link)).toEqual([LEAD, FINAL]);
    const handoff = `${NO_WORK_RECORD.join("/")}/inception/${RE_STAGE}/developer-scan.md`;
    expect(record[0].command).toContain(`--artifact ${handoff}`);
    mkdirSync(join(proj, dirname(handoff)), { recursive: true });
    writeFileSync(
      join(proj, handoff),
      "## Developer Code Scan Results\n\n### Scan Coverage\n\n- src/\n\n## Handoff Summary\n\nCurrent attempt.\n",
      "utf-8",
    );
    for (const row of record) {
      const recorded = runPrinted(proj, row.command);
      expect(recorded.rc, recorded.out).toBe(0);
      expect(recorded.out).toContain('"emitted":"PIPELINE_LINK_COMPLETED"');
    }
    const shard = Object.values(shards(proj));
    expect(shard).toHaveLength(1);
    const blocks = shard[0].split("\n---\n").filter((block) => block.includes(`**Workflow**: single-stage:${RE_STAGE}`));
    expect(blocks.map((block) => /\*\*Event\*\*: (\S+)/.exec(block)?.[1])).toEqual([
      "STAGE_STARTED",
      "PIPELINE_LINK_COMPLETED",
      "PIPELINE_LINK_COMPLETED",
    ]);
    writeCurrentCodekbStore(proj);
    const done = finish(proj);
    expect(done?.kind, JSON.stringify(done)).toBe("done");
    expect(done?.narration).toBe("The code knowledge base now matches the code.");
    leavesNoWork(proj);
  });

  test("a second run that reuses the store finishes", () => {
    const proj = noWorkProject();
    const current = writeCurrentCodekbStore(proj);
    startIsolated(proj);
    const reused = reuseStore(proj, current.store);
    expect(reused.rc, reused.out).toBe(0);
    expect(reused.out).toContain('"emitted":"ARTIFACT_REUSED"');
    const done = finish(proj);
    expect(done?.kind, JSON.stringify(done)).toBe("done");
    expect(done?.narration).toBe("The code knowledge base now matches the code.");
    leavesNoWork(proj);
  });

  test("a link with no isolated run open is refused and writes nothing", () => {
    const proj = noWorkProject();
    const refused = runLog(proj, LEAD, undefined, true);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("No active workflow is selected");
    expect(shards(proj)).toEqual({});
  });

  test("a link after the run closed is refused again and writes nothing", () => {
    const proj = noWorkProject();
    const current = writeCurrentCodekbStore(proj);
    startIsolated(proj);
    expect(reuseStore(proj, current.store).rc).toBe(0);
    expect(finish(proj)?.kind).toBe("done");
    expect(singleStageAttemptIsOpen(proj, RE_STAGE)).toBe(false);
    const before = shards(proj);
    const refused = runLog(proj, FINAL, undefined, true);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("No active workflow is selected");
    expect(shards(proj)).toEqual(before);
  });

  // The run's own question, as the stage protocol logs it: no `--single`.
  const QUESTION = ["decision", "--stage", RE_STAGE, "--decision", "Reuse it, or rescan?", "--options", "Reuse,Full rescan"];

  function runLogWords(proj: string, words: string[]): { rc: number; out: string } {
    const result = spawnSync(BUN, [LOG, ...words, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: childEnv(),
    });
    return { rc: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  test("the run's own question records beside its start, and log answers reads it back", () => {
    const proj = noWorkProject();
    startIsolated(proj);
    const asked = runLogWords(proj, QUESTION);
    expect(asked.rc, asked.out).toBe(0);
    const shard = Object.values(shards(proj));
    expect(shard).toHaveLength(1);
    expect(shard[0]).toContain("**Event**: DECISION_RECORDED");
    const answers = runLogWords(proj, ["answers", "--stage", RE_STAGE]);
    expect(answers.rc, answers.out).toBe(0);
    expect(answers.out).toContain("Reuse it, or rescan?");
    leavesNoWork(proj);
  });

  test("a question with no isolated run open, or after it closed, is refused and writes nothing", () => {
    const proj = noWorkProject();
    const refused = runLogWords(proj, QUESTION);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain("No active workflow is selected");
    expect(shards(proj)).toEqual({});
    const current = writeCurrentCodekbStore(proj);
    startIsolated(proj);
    expect(reuseStore(proj, current.store).rc).toBe(0);
    expect(finish(proj)?.kind).toBe("done");
    const before = shards(proj);
    const after = runLogWords(proj, QUESTION);
    expect(after.rc).not.toBe(0);
    expect(after.out).toContain("No active workflow is selected");
    expect(shards(proj)).toEqual(before);
  });
});
