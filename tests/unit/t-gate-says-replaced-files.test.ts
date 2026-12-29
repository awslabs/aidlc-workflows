// covers: subcommand:aidlc-orchestrate:report, subcommand:aidlc-orchestrate:next, subcommand:aidlc-bolt:checkpoint
// covers: function:broughtFilesChanged, function:broughtFilesLine, function:unheardBroughtFilesLine, function:workStartSourceBaseline, function:remoteBranchCopies
// covers: function:keepParkListing, subcommand:aidlc-orchestrate:park, subcommand:aidlc-state:unpark
//
// The build replaced the README the person brought and nothing on screen said
// so (t51, P182). The gate that approves Code Generation now says once which
// files the person had before the work started the build changed or deleted,
// with the command that puts each back when git holds the old copy, and plainly
// that there is no committed copy when it does not. A brownfield build's own
// code changes are not named; a file the work or a teammate added after the
// work started is not theirs; nothing is said when the engine cannot know. Built
// Unit by Unit, a Unit's approval names what that Unit changed and puts it back
// as that Unit found it. The gate itself is unchanged: no refusal, no question,
// no step. After a git pull, a teammate's files are not the build's change: a
// file exactly as the branch the person's branch tracks holds it, as merged
// here, is not named, and one the build changed on top of the teammate's copy
// is put back as the teammate left it. A submodule a teammate moved, pulled and
// updated, is read the same way, at the commit that branch records for it.
// What the person changed, or asked the agent for, while they had paused the
// work themselves during the build is theirs: it is not named, and a file of
// theirs the build changed again after the resume is named with no way back
// that takes out their edit.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, runOrchestrateNext, seedAidlcMemory, seedBoltDag, seededRecordDir, seededStateFile,
  toPortablePath,
} from "../harness/fixtures.ts";
import { createCodeGenerationProject, reply, reviewText, runNamed, stageDir, writePlan } from "../harness/code-generation-states.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { broughtFilesChanged, broughtFilesLine, withWayBack } from "../../dist/claude/.claude/tools/aidlc-brought-files.ts";
import { driveCodeGeneration, teammateTakes } from "../harness/early-start.ts";
import { cleanupTeamBuild, shellHook } from "../harness/team-build.ts";
import {
  addPendingPersonLines, artifactFilename, committedTextSha256, findStageBySlug, latestMainWorkflowStageRunFloorForProject, reviewArtifactFingerprint,
  sourceBaselineAuditFields, workspaceBaselineStageSlugs,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";

// The stage's checks run once before its review or gate, and again at the gate
// (completionChecksStep, t-checks-before-review); this file's fixture documents
// are not written for them and its subject is not them, so they stay off here.
process.env.AIDLC_DISABLE_SENSORS = "1";

setDefaultTimeout(600_000);
afterEach(cleanupTeamBuild);
const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

const REVIEWER = "aidlc-architecture-reviewer-agent";
const CHAT_A = "01995000-7a11-7000-8000-0000000b0001";
const CHAT_B = "01995000-7a11-7000-8000-0000000b0002";
const README = "# React Todo App\n\nA simple todo application.\n";

function chat(session: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { AIDLC_SESSION_OVERRIDE: session, AIDLC_SESSION_OVERRIDE_SOURCE: "payload", ...extra };
}

function git(proj: string, args: string[]): string {
  const run = spawnSync("git", args, {
    cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    env: { ...process.env, GIT_AUTHOR_NAME: "Person", GIT_AUTHOR_EMAIL: "person@example.com", GIT_COMMITTER_NAME: "Person", GIT_COMMITTER_EMAIL: "person@example.com" },
  });
  expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
  return run.stdout;
}

function next(proj: string, env: NodeJS.ProcessEnv = chat(CHAT_A)): Record<string, unknown> {
  const result = runOrchestrateNext(join(AIDLC_SRC, "tools/aidlc-orchestrate.ts"), proj, [], {
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0", ...env },
  });
  expect(result.directive, result.out).not.toBeNull();
  return result.directive as Record<string, unknown>;
}

interface Setup {
  type?: "Greenfield" | "Brownfield";
  policy?: "strict" | "relaxed" | "off";
  // The project is a folder (shop/) of its repository, as a monorepo's package is.
  folder?: boolean;
  // The person's files, there when the work starts.
  brought: Record<string, string>;
  git?: boolean;
  // Brought files the person never committed.
  uncommitted?: string[];
  // Added after the work started and before the build (a teammate's, an earlier attempt's).
  later?: Record<string, string>;
  // Brought files git stops tracking before the work starts, kept on disk as last committed.
  untracked?: string[];
  // A submodule at web with these files, from its own team remote, there when the work starts.
  web?: Record<string, string>;
  // Plan approval on, as bugfix ships it: the work stops at the code plan's question instead of beginning the build.
  planApproval?: "on";
}

// A poc project at Code Generation with plan approval off (t51's path), its
// work started over the person's files and the build begun.
function atBuild(setup: Setup): string {
  let proj = createCodeGenerationProject(setup.policy ?? "off", setup.planApproval ?? "off");
  created.push(proj);
  let root = proj;
  if (setup.folder) {
    root = toPortablePath(realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-repo-"))));
    created.push(root);
    renameSync(proj, join(root, "shop"));
    proj = join(root, "shop");
  }
  const stateFile = seededStateFile(proj);
  writeFileSync(stateFile, readFileSync(stateFile, "utf-8")
    .replace("- **Project Type**: Brownfield", `- **Project Type**: ${setup.type ?? "Greenfield"}`)
    .replace("- [ ] code-generation", "- [-] code-generation")
    .replace(/^(- \[.\] units-generation) \u2014 EXECUTE$/m, "$1 \u2014 SKIP"), "utf-8");
  for (const [path, text] of Object.entries(setup.brought)) {
    mkdirSync(dirname(join(proj, path)), { recursive: true });
    writeFileSync(join(proj, path), text, "utf-8");
  }
  if (setup.git) {
    git(root, ["init", "-q"]);
    git(proj, ["add", "-A", "--", ...Object.keys(setup.brought).filter((path) => !setup.uncommitted?.includes(path))]);
    git(proj, ["commit", "-qm", "the person's files"]);
    if (setup.untracked) {
      git(proj, ["rm", "-q", "--cached", "--", ...setup.untracked]);
      git(proj, ["commit", "-qm", "stop tracking them"]);
    }
    if (setup.web) {
      const web = `${proj}-web`;
      created.push(web, `${web}.git`);
      write(web, setup.web);
      git(web, ["init", "-q"]);
      git(web, ["add", "-A"]);
      git(web, ["commit", "-qm", "the web page"]);
      git(web, ["init", "-q", "--bare", `${web}.git`]);
      git(web, ["remote", "add", "origin", `${web}.git`]);
      git(web, ["push", "-q", "-u", "origin", "HEAD"]);
      git(proj, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", toPortablePath(`${web}.git`), "web"]);
      git(proj, ["commit", "-qm", "the web page as a submodule"]);
    }
  }
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "poc", ...sourceBaselineAuditFields(proj, workspaceBaselineStageSlugs()) }, proj);
  for (const [path, text] of Object.entries(setup.later ?? {})) {
    mkdirSync(dirname(join(proj, path)), { recursive: true });
    writeFileSync(join(proj, path), text, "utf-8");
  }
  appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", ...sourceBaselineAuditFields(proj, "code-generation") }, proj);
  next(proj);
  writePlan(proj);
  const step = next(proj);
  expect(step.kind, JSON.stringify(step).slice(0, 600)).toBe(setup.planApproval === "on" ? "ask" : "run-stage");
  return proj;
}

function write(proj: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(proj, path)), { recursive: true });
    writeFileSync(join(proj, path), text, "utf-8");
  }
}

// The stage's review, asked for and recorded READY.
function reviewed(proj: string, iteration: number, env: NodeJS.ProcessEnv): void {
  const review = `bun .claude/tools/aidlc.ts engine log review --stage code-generation --reviewer ${REVIEWER} --iteration ${iteration}`;
  const requested = runNamed(proj, review, env);
  const reviewFile = (JSON.parse(requested.stdout || "{}") as { reviewFile?: string }).reviewFile;
  expect(reviewFile, requested.stdout + requested.stderr).toBeTruthy();
  mkdirSync(dirname(join(proj, reviewFile!)), { recursive: true });
  writeFileSync(join(proj, reviewFile!), reviewText(REVIEWER).replace("**Iteration:** 1", `**Iteration:** ${iteration}`), "utf-8");
  expect(runNamed(proj, `${review} --verdict READY`, env).status).toBe(0);
}

// The build's own outputs, the review READY, and the gate opened as the agent opens it.
function openGate(proj: string, env: NodeJS.ProcessEnv = chat(CHAT_A)): Record<string, unknown> {
  write(proj, { "src/slugify.ts": "export const slugify = (s: string) => s;\n" });
  writeFileSync(join(stageDir(proj), "traceability.json"), "{}\n", "utf-8");
  writeFileSync(join(stageDir(proj), "code-summary.md"), "# Code Summary\n", "utf-8");
  reviewed(proj, 1, env);
  return report(proj, "awaiting-approval", env);
}

function report(proj: string, result: string, env: NodeJS.ProcessEnv = chat(CHAT_A), extra = ""): Record<string, unknown> {
  const ran = runNamed(proj, `bun .claude/tools/aidlc.ts engine orchestrate report --stage code-generation --result ${result}${extra}`, env);
  const step = JSON.parse(ran.stdout.trim().split("\n").at(-1) || "{}") as Record<string, unknown>;
  expect(step.kind, ran.stdout + ran.stderr).toBe("print");
  return step;
}

const said = (step: Record<string, unknown>): string => String(step.narration ?? "");

describe("t-gate-says-replaced-files", () => {
  test("no git: the build replaced the README the person brought; the gate says so and that there is no committed copy", () => {
    const proj = atBuild({ brought: { "README.md": README } });
    write(proj, { "README.md": "# React Todo App\n\nRun npm install, then npm run dev.\n" });
    const gate = openGate(proj);
    expect(said(gate)).toContain(
      "The build changed README.md, a file you had before this work started. There is no committed copy to put back.",
    );
    // The gate is the same gate: its question and Approve target are untouched.
    expect(gate.next_stage, JSON.stringify(gate)).toBe("Build and Test");
  });

  test("git: one command puts back the changed README and the deleted LICENSE, and it works", () => {
    const proj = atBuild({ git: true, brought: { "README.md": README, LICENSE: "MIT\n", "src/base.ts": "export const base = true;\n" } });
    write(proj, { "README.md": "# Replaced\n" });
    unlinkSync(join(proj, "LICENSE"));
    const line = said(openGate(proj));
    const expected = "The build changed README.md and deleted LICENSE, files you had before this work started. " +
      "To put them back, run `git checkout HEAD -- LICENSE README.md`.";
    expect(line).toContain(expected);
    git(proj, ["checkout", "HEAD", "--", "LICENSE", "README.md"]);
    expect(readFileSync(join(proj, "README.md"), "utf-8")).toBe(README);
    expect(readFileSync(join(proj, "LICENSE"), "utf-8")).toBe("MIT\n");
  });

  test("git: the build committed its own README; the command names the commit that holds the person's", () => {
    const proj = atBuild({ git: true, brought: { "README.md": README } });
    const theirs = git(proj, ["rev-parse", "--short", "HEAD"]).trim();
    write(proj, { "README.md": "# The app's own\n" });
    git(proj, ["commit", "-qam", "the build"]);
    expect(said(openGate(proj))).toContain(`To put it back, run \`git checkout ${theirs} -- README.md\`.`);
  });

  test("git: a file the person never committed has no committed copy, said beside the one that has", () => {
    const proj = atBuild({ git: true, brought: { "README.md": README, "NOTES.md": "my notes\n" }, uncommitted: ["NOTES.md"] });
    write(proj, { "README.md": "# Replaced\n", "NOTES.md": "the build's notes\n" });
    expect(said(openGate(proj))).toContain(
      "The build changed NOTES.md and README.md, files you had before this work started. " +
        "To put README.md back, run `git checkout HEAD -- README.md`; NOTES.md has no committed copy to put back.",
    );
  });

  test("brownfield: the code the work changes is not named; the README it replaced is", () => {
    const proj = atBuild({
      type: "Brownfield",
      git: true,
      brought: { "README.md": README, "src/app.ts": "export const app = 1;\n", "package.json": "{}\n", ".env": "KEY=1\n" },
    });
    write(proj, { "README.md": "# Replaced\n", "src/app.ts": "export const app = 2;\n", "package.json": "{\"x\":1}\n" });
    const line = said(openGate(proj));
    expect(line).toContain("The build changed README.md, a file you had before this work started. " +
      "To put it back, run `git checkout HEAD -- README.md`.");
    expect(line).not.toContain("src/app.ts");
    expect(line).not.toContain("package.json");
  });

  test("brownfield: a Dockerfile and a YAML config are read as code by name and not named, as the guide says", () => {
    const proj = atBuild({
      type: "Brownfield",
      git: true,
      brought: { "README.md": README, Dockerfile: "FROM node:20\n", "config.yaml": "port: 3000\n" },
    });
    write(proj, { "README.md": "# Replaced\n", Dockerfile: "FROM node:22\n", "config.yaml": "port: 8080\n" });
    const line = said(openGate(proj));
    expect(line).toContain("The build changed README.md, a file you had before this work started.");
    expect(line).not.toContain("Dockerfile");
    expect(line).not.toContain("config.yaml");
  });

  test("brownfield: ES modules, stylesheets, F#, Razor, Gradle and Windows scripts are read as code by name and not named", () => {
    const code: Record<string, string> = {
      "src/app.mjs": "export const app = 1;\n",
      "styles/site.scss": "$c: red;\n",
      "Program.fs": "printfn \"hi\"\n",
      "Views/Index.cshtml": "<p>hi</p>\n",
      "build.gradle": "plugins {}\n",
      "run.cmd": "@echo off\n",
    };
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, ...code } });
    write(proj, {
      "README.md": "# Replaced\n",
      ...Object.fromEntries(Object.entries(code).map(([path, text]) => [path, `${text}// changed\n`])),
    });
    const line = said(openGate(proj));
    expect(line).toContain("The build changed README.md, a file you had before this work started.");
    for (const path of Object.keys(code)) expect(line).not.toContain(path);
  });

  test("the person's AGENTS.md rewritten by the build is named", () => {
    const proj = atBuild({ brought: { "AGENTS.md": "# Our team's rules\n" } });
    write(proj, { "AGENTS.md": "# Generated\n" });
    expect(said(openGate(proj))).toContain("The build changed AGENTS.md, a file you had before this work started.");
  });

  test("control: files the work or a teammate added after the work started, then changed, and new files: nothing", () => {
    const proj = atBuild({ brought: { "README.md": README }, later: { "CONTRIBUTING.md": "a teammate's\n", "docs/notes.md": "an earlier attempt's\n" } });
    write(proj, { "CONTRIBUTING.md": "changed\n", "docs/notes.md": "changed\n", "docs/new.md": "new\n" });
    expect(said(openGate(proj))).not.toContain("you had before this work started");
  });

  test("control: a build that leaves the person's files alone says nothing about them", () => {
    const proj = atBuild({ brought: { "README.md": README, LICENSE: "MIT\n" } });
    expect(said(openGate(proj))).not.toContain("you had before this work started");
  });

  test("control: no listing of the work's start on this machine (a teammate's clone): nothing", () => {
    const proj = atBuild({ brought: { "README.md": README }, later: { "CONTRIBUTING.md": "a teammate's\n" } });
    const dir = join(seededRecordDir(proj), ".aidlc-engine", "source-review", "code-generation");
    const audit = readdirSync(join(seededRecordDir(proj), "audit")).map((name) => readFileSync(join(seededRecordDir(proj), "audit", name), "utf-8")).join("\n");
    const started = /WORKFLOW_STARTED[\s\S]*?\*\*Source Baseline\*\*: (\S+)/.exec(audit)?.[1] ?? "";
    const hash = /([0-9a-f]{64})$/.exec(started)?.[1] ?? "";
    expect(hash, started).not.toBe("");
    unlinkSync(join(dir, `baseline-${hash.slice(0, 12)}.tsv`));
    write(proj, { "README.md": "# Replaced\n" });
    expect(said(openGate(proj))).not.toContain("you had before this work started");
  });

  test("once: the gate shown again in the same chat, or after a revision, does not repeat it; a new chat hears it once", () => {
    const proj = atBuild({ brought: { "README.md": README } });
    write(proj, { "README.md": "# Replaced\n" });
    const line = "The build changed README.md, a file you had before this work started.";
    expect(said(openGate(proj))).toContain(line);
    // The Stop hook's own read of the next step is not the person hearing it.
    // A second chat opens on the work: the person types there.
    expect(reply(proj, "/aidlc", CHAT_B).status).toBe(0);
    next(proj, chat(CHAT_B, { AIDLC_STOP_HOOK_PROBE: "1" }));
    expect(said(next(proj))).not.toContain(line);
    expect(said(next(proj, chat(CHAT_B)))).toContain(line);
    expect(said(next(proj, chat(CHAT_B)))).not.toContain(line);
    const env = chat(CHAT_A, { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
    report(proj, "rejected", env, " --user-input 'Request Changes' --reason 'rename the handler'");
    write(proj, { "src/slugify.ts": "export const slugify = (title: string) => title;\n" });
    reviewed(proj, 1, env);
    expect(said(report(proj, "revised", env))).not.toContain(line);
  });

  test("a redo of Code Generation that replaces the README again says it again, once", () => {
    const proj = atBuild({ brought: { "README.md": README } });
    write(proj, { "README.md": "# Replaced\n" });
    const line = "The build changed README.md, a file you had before this work started.";
    expect(said(openGate(proj))).toContain(line);
    // The person had it put back, and the build starts again over their files.
    write(proj, { "README.md": README });
    appendAuditEntry("STAGE_JUMPED", {
      "From stage": "code-generation", "To stage": "code-generation", Direction: "BACKWARD",
      ...sourceBaselineAuditFields(proj, "code-generation"),
    }, proj);
    appendAuditEntry("STAGE_STARTED", { Stage: "code-generation", ...sourceBaselineAuditFields(proj, "code-generation") }, proj);
    write(proj, { "README.md": "# Replaced\n" });
    expect(said(openGate(proj))).toContain(line);
  });

  test("more than ten: deleted and top-level files first, ten by name, and the command covers every one git holds", () => {
    const brought: Record<string, string> = { "README.md": README, LICENSE: "MIT\n" };
    for (let i = 1; i <= 11; i++) brought[`docs/page-${String(i).padStart(2, "0")}.md`] = `page ${i}\n`;
    const proj = atBuild({ git: true, brought });
    unlinkSync(join(proj, "LICENSE"));
    write(proj, Object.fromEntries(Object.keys(brought).filter((path) => path !== "LICENSE").map((path) => [path, "# Replaced\n"])));
    const line = said(openGate(proj));
    expect(line).toContain(
      "The build changed or deleted 13 files you had before this work started: LICENSE, README.md, docs/page-01.md, " +
        "docs/page-02.md, docs/page-03.md, docs/page-04.md, docs/page-05.md, docs/page-06.md, docs/page-07.md, " +
        "docs/page-08.md and 3 more. To put them back, run `git checkout HEAD -- LICENSE README.md docs/page-01.md",
    );
    expect(line).toContain("docs/page-11.md`.");
  });

  test("git: a committed file over a megabyte is put back by the command too", () => {
    const big = `${"a line of the person's notes\n".repeat(60_000)}`;
    expect(big.length).toBeGreaterThan(1024 * 1024);
    const proj = atBuild({ git: true, brought: { "docs/notes.md": big } });
    write(proj, { "docs/notes.md": "# Replaced\n" });
    expect(said(openGate(proj))).toContain("To put it back, run `git checkout HEAD -- docs/notes.md`.");
  });

  test("git: a path no shell quoting passes to git as that one file is named as held by git, with no command", () => {
    const proj = atBuild({ git: true, brought: { "docs/[draft] plan.md": "draft\n" } });
    write(proj, { "docs/[draft] plan.md": "# Replaced\n" });
    const line = said(openGate(proj));
    expect(line).toContain("The build changed docs/[draft] plan.md, a file you had before this work started. Git holds docs/[draft] plan.md.");
    expect(line).not.toContain("git checkout");
  });

  test("git: a listing taken over CRLF bytes still finds the committed copy", () => {
    const crlf = "# React Todo App\r\n\r\nA simple todo application.\r\n";
    const before = process.env.AIDLC_TEST_RAW_LINE_ENDINGS;
    process.env.AIDLC_TEST_RAW_LINE_ENDINGS = "1";
    let proj: string;
    try {
      proj = atBuild({ git: true, brought: { "README.md": crlf } });
    } finally {
      if (before === undefined) delete process.env.AIDLC_TEST_RAW_LINE_ENDINGS;
      else process.env.AIDLC_TEST_RAW_LINE_ENDINGS = before;
    }
    write(proj, { "README.md": "# Replaced\n" });
    expect(said(openGate(proj))).toContain("To put it back, run `git checkout HEAD -- README.md`.");
  });

  test("more than ten, the build committed its own: the line names only what it looked up", () => {
    const brought: Record<string, string> = { "NOTES.md": "my notes\n" };
    for (let i = 1; i <= 12; i++) brought[`docs/page-${String(i).padStart(2, "0")}.md`] = `page ${i}\n`;
    const proj = atBuild({ git: true, brought, uncommitted: ["NOTES.md"] });
    const theirs = git(proj, ["rev-parse", "--short", "HEAD"]).trim();
    write(proj, Object.fromEntries(Object.keys(brought).map((path) => [path, "# Replaced\n"])));
    git(proj, ["add", "-A", "--", "docs"]);
    git(proj, ["commit", "-qm", "the build"]);
    const line = said(openGate(proj));
    expect(line).toContain("The build changed or deleted 13 files you had before this work started: NOTES.md, docs/page-01.md,");
    expect(line).toContain(`To put back the ones found in git, run \`git checkout ${theirs} -- docs/page-01.md`);
    expect(line).toContain("; NOTES.md has no committed copy to put back.");
    expect(line).not.toContain("the others");
  });

  test("a path with a space is quoted the way every shell reads it", () => {
    const proj = atBuild({ git: true, brought: { "docs/how to run.md": "steps\n" } });
    write(proj, { "docs/how to run.md": "# Replaced\n" });
    expect(said(openGate(proj))).toContain('To put it back, run `git checkout HEAD -- "docs/how to run.md"`.');
  });
});

// Construction Checkpoints (feature and the other scopes with Units Generation):
// each Unit's checkpoint approves its build, and the stage gate the engine
// settles after them is bookkeeping. The t-approval-says-what-was-left-out
// fixture: one solo intent in Construction, Units alpha and beta.
const UNIT_STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation"];

// A team's build whose repo sits beside the workspace (x2783-s8): the way back
// names the folder the repo is in, read from the workspace, as git needs it.
describe("t-gate-says-replaced-files for a repo beside the workspace", () => {
  test("the command puts the file back from the workspace, in the folder repos.local.json puts the repo", () => {
    const ws = createTestProject();
    created.push(ws);
    const outside = join(dirname(ws), `${basename(ws)}-alerts-web`);
    created.push(outside);
    mkdirSync(outside, { recursive: true });
    git(outside, ["init", "-q"]);
    writeFileSync(join(outside, "README.md"), README, "utf-8");
    git(outside, ["add", "-A"]);
    git(outside, ["commit", "-qm", "the team's files"]);
    // The content the build replaced, as the walk hashes it.
    const sha = committedTextSha256(Buffer.from(README, "utf-8"));
    writeFileSync(join(ws, "repos.json"), `${JSON.stringify({ repos: [{ name: "alerts-web", path: "../alerts-web" }] })}\n`, "utf-8");
    writeFileSync(join(ws, "aidlc", "repos.local.json"), `${JSON.stringify({ repos: [{ name: "alerts-web", path: `../${basename(outside)}` }] })}\n`, "utf-8");
    writeFileSync(join(outside, "README.md"), "# Replaced\n", "utf-8");
    const line = broughtFilesLine(withWayBack(ws, [{ repo: "alerts-web", path: "README.md", deleted: false, sha }]));
    expect(line).toContain(`To put it back, run \`git -C ../${basename(outside)} checkout HEAD -- README.md\`.`);
    git(ws, ["-C", `../${basename(outside)}`, "checkout", "HEAD", "--", "README.md"]);
    expect(readFileSync(join(outside, "README.md"), "utf-8")).toBe(README);
  });
});

function checkpointProject(review: "none" | "advisory" = "none"): string {
  const p = createTestProject();
  created.push(p);
  seedAidlcMemory(p);
  writeFileSync(seededStateFile(p), `# AI-DLC State Tracking
## Project Information
- **Project**: Changed files
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: feature
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: unit-major
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: gated
- **Review Override**: ${review}
- **Change Control**: strict
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${UNIT_STAGES.map((stage) => review === "advisory"
    ? stage === "code-generation" ? `- [-] ${stage} \u2014 EXECUTE` : `- [S] ${stage} \u2014 SKIP`
    : stage === "functional-design" ? `- [-] ${stage} \u2014 EXECUTE` : `- [ ] ${stage} \u2014 EXECUTE`).join("\n")}
- [ ] build-and-test \u2014 EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: ${review === "advisory" ? "code-generation" : "functional-design"}
- **Status**: Running
`);
  seedBoltDag(p, ["alpha", "beta"]);
  write(p, { "README.md": README, "src/alpha.ts": "export const alpha = 1;\n", "src/beta.ts": "export const beta = 1;\n" });
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", ...sourceBaselineAuditFields(p, workspaceBaselineStageSlugs()) }, p);
  return p;
}

// Each stage's outputs for a Unit, with its completion receipt.
function cover(p: string, unit: string, stages: readonly string[] = UNIT_STAGES) {
  for (const slug of stages) {
    const stage = findStageBySlug(slug)!;
    const output = join(seededRecordDir(p), "construction", unit, slug);
    mkdirSync(output, { recursive: true });
    for (const name of stage.produces ?? []) {
      const body = slug === "code-generation" && name === "traceability"
        ? JSON.stringify({ stage: slug, unit, upstream_ids: ["AC1.1.1"], coverage: [{ id: "AC1.1.1", status: "OK", target: `src/${unit}.ts` }] }, null, 2)
        : `# ${unit} ${name}\n`;
      writeFileSync(join(output, artifactFilename(name)), body);
    }
    if (stage.workspace_requires) {
      writeFileSync(join(output, "source-manifest.json"), JSON.stringify({ stage: slug, unit, version: 1, writes: [{ path: `src/${unit}.ts` }] }));
    }
    appendAuditEntry("UNIT_COMPLETED", {
      Stage: slug, Unit: unit, Mode: "wave",
      "Run floor": latestMainWorkflowStageRunFloorForProject(p, slug, true, unit),
      "Artifact Fingerprint": reviewArtifactFingerprint(p, stage, unit, { requireRequiredArtifacts: true })!,
    }, p);
  }
}

function tool(p: string, name: string, args: string[], env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" }) {
  const result = spawnSync(process.execPath, [join(AIDLC_SRC, `tools/aidlc-${name}.ts`), ...args, "--project-dir", p], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env,
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as Record<string, unknown>;
}

// The person's recorded check for every Unit, as the checkpoint asks for it.
function recordCommand(p: string) {
  const script = join(seededRecordDir(p), "check.cjs");
  writeFileSync(script, "process.exit(0);");
  const quote = (value: string) => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(script)}`;
  const identity = ["--stage", "code-generation", "--checkpoint", "verification-command", "--command", command, "--session", CHAT_A];
  tool(p, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"]);
  expect(reply(p, "Approve", CHAT_A).status).toBe(0);
  tool(p, "log", ["answer", ...identity, "--details", "Approve"]);
  tool(p, "state", ["set-construction-verification-command", command]);
}

function askCheckpoint(p: string, unit: string): Record<string, unknown> {
  const verified = tool(p, "bolt", ["checkpoint", "--unit", unit, "--kind", "unit", "--action", "verify"]);
  expect(verified.verified, JSON.stringify(verified)).toBe(true);
  expect(JSON.stringify(verified)).not.toContain("you had before this work started");
  return tool(p, "bolt", ["checkpoint", "--unit", unit, "--kind", "unit", "--action", "ask", "--session", CHAT_A]);
}

describe("t-gate-says-replaced-files at a Unit checkpoint", () => {
  test("the Unit's checkpoint says it once, beside the question; the next Unit's and the settled stage gate do not", () => {
    const p = checkpointProject();
    recordCommand(p);
    cover(p, "alpha");
    write(p, { "README.md": "# The app's own\n" });
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    const alpha = askCheckpoint(p, "alpha");
    expect(alpha.changed_files, JSON.stringify(alpha)).toBe(
      "The build changed README.md, a file you had before this work started. There is no committed copy to put back.",
    );
    expect(reply(p, "Approve", CHAT_A).status).toBe(0);
    const approved = tool(p, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "approve", "--session", CHAT_A, "--user-input", "Approve"]);
    expect(approved.approved, JSON.stringify(approved)).toBe(true);
    cover(p, "beta");
    const steps: unknown[] = [next(p)];
    const beta = askCheckpoint(p, "beta");
    expect(beta.changed_files, JSON.stringify(beta)).toBeUndefined();
    expect(reply(p, "Approve", CHAT_A).status).toBe(0);
    steps.push(tool(p, "bolt", ["checkpoint", "--unit", "beta", "--kind", "unit", "--action", "approve", "--session", CHAT_A, "--user-input", "Approve"]));
    // The stage gates the engine settles after the last Unit say nothing of it.
    const after = next(p);
    expect(after.stage, JSON.stringify(after).slice(0, 400)).toBe("build-and-test");
    steps.push(after);
    for (const step of steps) expect(JSON.stringify(step)).not.toContain("you had before this work started");
  });
  test("the person answered while the Unit's review ran: the question is not shown, and the line rides the next step", () => {
    // Code Generation the only Construction step, so alpha's checkpoint is that step's.
    const p = checkpointProject("advisory");
    recordCommand(p);
    cover(p, "alpha", ["code-generation"]);
    write(p, { "README.md": "# The app's own\n" });
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    const review = ["review", "--stage", "code-generation", "--reviewer", REVIEWER, "--unit", "alpha", "--iteration", "1"];
    const requested = tool(p, "log", review);
    expect(reply(p, "approve it as it is", CHAT_A).status).toBe(0);
    const file = join(p, String(requested.reviewFile));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
    tool(p, "log", [...review, "--verdict", "READY"]);
    const asked = askCheckpoint(p, "alpha");
    expect(asked.earlier_reply, JSON.stringify(asked)).toBe("approve it as it is");
    expect(asked.changed_files).toBeUndefined();
    const approved = tool(p, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "approve", "--session", CHAT_A, "--user-input", "approve it as it is"]);
    expect(approved.approved, JSON.stringify(approved)).toBe(true);
    const following = next(p);
    const told = (step: Record<string, unknown>): string =>
      `${Array.isArray(step.change_notices) ? step.change_notices.join(" ") : ""} ${String(step.narration ?? "")}`;
    expect(following.change_notices, JSON.stringify(following).slice(0, 600)).toContain(
      "The build changed README.md, a file you had before this work started. There is no committed copy to put back.",
    );
    expect(String(following.narration ?? "")).not.toContain("you had before this work started");
    expect(told(next(p))).not.toContain("you had before this work started");
  });

  // On Claude Code's interactive CLI no step hands the agent a line kept for the person's reply, so the Unit's own
  // question shows it: the shell hook after the call that asks it, right above its box.
  test("on Claude Code's interactive CLI the shell hook after the Unit checkpoint's question shows a line kept for the reply, once", () => {
    const p = checkpointProject();
    recordCommand(p);
    cover(p, "alpha");
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    const kept = "The plan this build follows was closed by its lead. Your build is still here: carry it on, or tell me and I will hand it back.";
    expect(addPendingPersonLines(p, CHAT_A, [kept], { forReply: true })).toBe(true);
    const cli = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", ...chat(CHAT_A, { CLAUDE_CODE_ENTRYPOINT: "cli" }) };
    const verified = tool(p, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "verify"], cli);
    expect(verified.verified, JSON.stringify(verified)).toBe(true);
    const asked = tool(p, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "ask", "--session", CHAT_A], cli);
    expect(JSON.stringify(asked)).not.toContain(kept);
    expect(shellHook(p, cli, CHAT_A)).toBe(JSON.stringify({ systemMessage: kept }));
    expect(shellHook(p, cli, CHAT_A)).toBe("");
  });
});

// One Unit after another, the person's .gitignore in git: each Unit's approval
// names the person's files that Unit changed and puts each back as that Unit
// found it (its own listing, taken when its first Code Generation step is
// handed out), so the way back never drops what an earlier Unit's approval
// kept (x2783-f8 leg A: the second Unit's command named the commit before the
// first Unit). Code Generation is the one Construction stage each Unit runs.
const GITIGNORE = "node_modules/\n";
const GITIGNORE_ALPHA = `${GITIGNORE}orders.json\n`;
const GITIGNORE_BETA = `${GITIGNORE_ALPHA}__pycache__/\n`;
const TEAM_ENV = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };

function unitsProject(team: boolean): string {
  const p = createTestProject();
  created.push(p);
  seedAidlcMemory(p);
  writeFileSync(seededStateFile(p), `# AI-DLC State Tracking
## Project Information
- **Project**: Changed files
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: feature
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Plan Approval**: off (set by you)
- **Construction Iteration**: unit-major
${team ? "- **Unit Ownership**: team\n- **Unit Gate Rhythm**: per-stage\n" : "- **Unit Ownership**: solo\n- **Construction Checkpoints**: enabled\n- **Construction Execution**: serial\n"}- **Construction Autonomy Mode**: gated
- **Review Override**: none
- **Change Control**: strict
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${UNIT_STAGES.map((stage) => stage === "code-generation" ? `- [-] ${stage} \u2014 EXECUTE` : `- [S] ${stage} \u2014 SKIP`).join("\n")}
- [ ] build-and-test \u2014 EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: code-generation
- **Status**: Running
`);
  seedBoltDag(p, ["alpha", "beta"]);
  write(p, { ".gitignore": GITIGNORE, "README.md": README });
  git(p, ["init", "-q"]);
  git(p, ["add", "--", ".gitignore", "README.md"]);
  git(p, ["commit", "-qm", "the person's files"]);
  appendAuditEntry("WORKFLOW_STARTED", { Scope: "feature", ...sourceBaselineAuditFields(p, workspaceBaselineStageSlugs()) }, p);
  return p;
}

const unitListings = (p: string): string[] => {
  try {
    return readdirSync(join(seededRecordDir(p), ".aidlc-engine", "brought-files")).filter((name) => name.startsWith("unit-"));
  } catch {
    return [];
  }
};

// The Unit's Code Generation step, handed out before the Unit writes anything.
function unitStep(p: string, unit: string): void {
  const step = next(p, chat(CHAT_A, { AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" }));
  expect(step.kind, JSON.stringify(step).slice(0, 600)).toBe("run-stage");
  expect([step.stage, step.unit]).toEqual(["code-generation", unit]);
}

// The Unit's build: its code, the person's file changed, and its outputs with the receipt.
function unitBuild(p: string, unit: string, files: Record<string, string>, commit: boolean): void {
  write(p, { [`src/${unit}.ts`]: `export const ${unit} = 1;\n`, ...files });
  if (commit) {
    git(p, ["add", "--", `src/${unit}.ts`, ...Object.keys(files)]);
    git(p, ["commit", "-qm", `${unit}: built`]);
  }
  cover(p, unit, ["code-generation"]);
}

const teamGate = (p: string, unit: string, session: string): Record<string, unknown> =>
  tool(p, "orchestrate", ["report", "--stage", "code-generation", "--unit", unit, "--result", "awaiting-approval"],
    { ...TEAM_ENV, AIDLC_SESSION_OVERRIDE: session, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" });

describe("t-gate-says-replaced-files: a later Unit's approval puts back only that Unit's change", () => {
  test("team Units: the second Unit's gate restores .gitignore as that Unit found it, and the first Unit's line stays", () => {
    const p = unitsProject(true);
    const first = git(p, ["rev-parse", "--short", "HEAD"]).trim();
    unitStep(p, "alpha");
    unitBuild(p, "alpha", { ".gitignore": GITIGNORE_ALPHA }, true);
    // The first Unit's line is the line a build with no Units says.
    expect(said(teamGate(p, "alpha", CHAT_A))).toContain(
      `The build changed .gitignore, a file you had before this work started. To put it back, run \`git checkout ${first} -- .gitignore\`.`,
    );
    tool(p, "orchestrate", ["report", "--stage", "code-generation", "--unit", "alpha", "--result", "approved", "--user-input", "Approve"], TEAM_ENV);
    unitStep(p, "beta");
    unitBuild(p, "beta", { ".gitignore": GITIGNORE_BETA }, false);
    // A new chat at the second Unit's gate, as in the leg.
    expect(said(teamGate(p, "beta", CHAT_B))).toContain(
      "The build changed .gitignore, a file you had before this work started. To put it back, run `git checkout HEAD -- .gitignore`.",
    );
    git(p, ["checkout", "HEAD", "--", ".gitignore"]);
    expect(readFileSync(join(p, ".gitignore"), "utf-8")).toBe(GITIGNORE_ALPHA);
    // Each Unit's listing was taken at its own step.
    expect(unitListings(p)).toHaveLength(2);
  });

  test("checkpoints: the second Unit's checkpoint names the commit holding the file as it found it", () => {
    const p = unitsProject(false);
    recordCommand(p);
    const first = git(p, ["rev-parse", "--short", "HEAD"]).trim();
    unitStep(p, "alpha");
    unitBuild(p, "alpha", { ".gitignore": GITIGNORE_ALPHA }, true);
    const alphaCommit = git(p, ["rev-parse", "--short", "HEAD"]).trim();
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    expect(askCheckpoint(p, "alpha").changed_files).toBe(
      `The build changed .gitignore, a file you had before this work started. To put it back, run \`git checkout ${first} -- .gitignore\`.`,
    );
    expect(reply(p, "Approve", CHAT_A).status).toBe(0);
    tool(p, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "approve", "--session", CHAT_A, "--user-input", "Approve"]);
    unitStep(p, "beta");
    // The second Unit commits its own build: the command names the first Unit's commit.
    unitBuild(p, "beta", { ".gitignore": GITIGNORE_BETA }, true);
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("beta");
    expect(askCheckpoint(p, "beta").changed_files).toBe(
      `The build changed .gitignore, a file you had before this work started. To put it back, run \`git checkout ${alphaCommit} -- .gitignore\`.`,
    );
    expect(unitListings(p)).toHaveLength(2);
  });

  test("checkpoints: the first Unit's change never committed, so the second Unit's has no committed copy; a file it left alone is not named", () => {
    const p = unitsProject(false);
    recordCommand(p);
    unitStep(p, "alpha");
    unitBuild(p, "alpha", { ".gitignore": GITIGNORE_ALPHA, "README.md": "# The app's own\n" }, false);
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    expect(askCheckpoint(p, "alpha").changed_files).toBe(
      "The build changed .gitignore and README.md, files you had before this work started. " +
        "To put them back, run `git checkout HEAD -- .gitignore README.md`.",
    );
    expect(reply(p, "Approve", CHAT_A).status).toBe(0);
    tool(p, "bolt", ["checkpoint", "--unit", "alpha", "--kind", "unit", "--action", "approve", "--session", CHAT_A, "--user-input", "Approve"]);
    unitStep(p, "beta");
    unitBuild(p, "beta", { ".gitignore": GITIGNORE_BETA }, false);
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("beta");
    expect(askCheckpoint(p, "beta").changed_files).toBe(
      "The build changed .gitignore, a file you had before this work started. There is no committed copy to put back.",
    );
  });
});

// The person pauses the work themselves during the build (/aidlc park) and
// asks the agent for an edit in the project, which AI-DLC's guard lets
// through; they pick the work up again and the build goes on.
describe("t-gate-says-replaced-files: what the person changed while they had paused the work", () => {
  const PERSON = { ...process.env, ...chat(CHAT_A) };
  const LICENSE = "MIT\n";

  // The agent's file write, through AI-DLC's PreToolUse hooks as Claude Code fires them: they let it through.
  function agentWrites(proj: string, rel: string, text: string): void {
    const input = { hook_event_name: "PreToolUse", session_id: CHAT_A, cwd: proj, tool_name: "Write", tool_input: { file_path: join(proj, rel), content: text } };
    const r = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "guard-tool-call"], {
      cwd: proj, encoding: "utf-8", input: JSON.stringify(input), timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: { ...PERSON, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    write(proj, { [rel]: text });
  }

  // The person's `/aidlc park`, run as the engine names it for them; or the agent's own park, with no word of theirs.
  function parks(proj: string, theirs = true): void {
    if (theirs) expect(reply(proj, "/aidlc park", CHAT_A).status).toBe(0);
    tool(proj, "orchestrate", ["park", ...(theirs ? ["--person-asked"] : [])], PERSON);
    expect(readFileSync(seededStateFile(proj), "utf-8").includes("- **Parked By**: person")).toBe(theirs);
  }

  // `/aidlc --resume`: the pause lifted.
  function resumes(proj: string): void {
    expect(reply(proj, "/aidlc --resume", CHAT_A).status).toBe(0);
    tool(proj, "state", ["unpark"], PERSON);
    expect(readFileSync(seededStateFile(proj), "utf-8")).not.toContain("- **Parked**:");
  }

  // Their Approve Plan, recorded as the agent records it; the step that begins the build.
  function approvesPlan(proj: string): void {
    expect(next(proj).ask_type).toBe("plan-approval");
    expect(reply(proj, "Approve Plan", CHAT_A).status).toBe(0);
    tool(proj, "log", ["answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", "Approve Plan"], PERSON);
    expect(next(proj).kind).toBe("run-stage");
  }

  const pauseListings = (proj: string): string[] => {
    try {
      return readdirSync(join(seededRecordDir(proj), ".aidlc-engine", "brought-files"))
        .filter((name) => name.startsWith("paused-")).map((name) => join(seededRecordDir(proj), ".aidlc-engine", "brought-files", name));
    } catch {
      return [];
    }
  };

  const ASKED = `${README}\nPrices are kept in cents.\n`;

  test("paused at the code plan question: an edit of theirs to a file the plan does not name is not named after the build", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(proj);
    agentWrites(proj, "README.md", ASKED);
    resumes(proj);
    approvesPlan(proj);
    const gate = openGate(proj);
    expect(said(gate)).toContain("Code Generation is ready for your review.");
    expect(said(gate)).not.toContain("README.md");
    expect(readFileSync(join(proj, "README.md"), "utf-8")).toBe(ASKED);
  });

  test("a file deleted while paused, and one changed in a second pause during the build, are not named", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README, LICENSE, "CHANGELOG.md": "# Changelog\n" } });
    parks(proj);
    const rm = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "guard-tool-call"], {
      cwd: proj, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: CHAT_A, cwd: proj, tool_name: "Bash", tool_input: { command: "rm LICENSE" } }),
      env: { ...PERSON, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
    });
    expect(rm.status, `${rm.stdout}${rm.stderr}`).toBe(0);
    unlinkSync(join(proj, "LICENSE"));
    resumes(proj);
    approvesPlan(proj);
    parks(proj);
    agentWrites(proj, "CHANGELOG.md", "# Changelog\n\n- Zero is a price.\n");
    resumes(proj);
    expect(next(proj).kind).toBe("run-stage");
    const gate = openGate(proj);
    expect(said(gate)).not.toContain("LICENSE");
    expect(said(gate)).not.toContain("CHANGELOG.md");
  });

  test("a file they edited while paused and the build changed again: said in its own sentence, with no way back that takes out their edit", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README, LICENSE } });
    parks(proj);
    agentWrites(proj, "README.md", ASKED);
    resumes(proj);
    approvesPlan(proj);
    write(proj, { "README.md": `${ASKED}\nformatPrice(0) is $0.00.\n`, LICENSE: "MIT, 2026\n" });
    const line = said(openGate(proj));
    expect(line).toContain("The build changed LICENSE, a file you had before this work started. To put it back, run `git checkout HEAD -- LICENSE`.");
    expect(line).toContain(
      "The build also changed README.md, after the edit you made to it while the work was paused. " +
        "Your edit was never saved in git, so putting the file back from git would remove your edit too.",
    );
    expect(line).not.toContain("-- README.md");
  });

  test("said alone, and with no git", () => {
    const alone = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(alone);
    agentWrites(alone, "README.md", ASKED);
    resumes(alone);
    approvesPlan(alone);
    write(alone, { "README.md": `${ASKED}\nformatPrice(0) is $0.00.\n` });
    expect(said(openGate(alone))).toContain(
      "The build changed README.md, after the edit you made to it while the work was paused. " +
        "Your edit was never saved in git, so putting the file back from git would remove your edit too.",
    );

    const noGit = atBuild({ planApproval: "on", brought: { "README.md": README } });
    parks(noGit);
    agentWrites(noGit, "README.md", ASKED);
    resumes(noGit);
    approvesPlan(noGit);
    write(noGit, { "README.md": `${ASKED}\nformatPrice(0) is $0.00.\n` });
    expect(said(openGate(noGit))).toContain(
      "The build changed README.md, after the edit you made to it while the work was paused. There is no saved copy to go back to.",
    );
  });

  test("their edit committed while paused and changed again by the build: the command gives back their version", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(proj);
    agentWrites(proj, "README.md", ASKED);
    git(proj, ["add", "--", "README.md"]);
    git(proj, ["commit", "-qm", "the person's note"]);
    resumes(proj);
    approvesPlan(proj);
    write(proj, { "README.md": `${ASKED}\nformatPrice(0) is $0.00.\n` });
    expect(said(openGate(proj))).toContain(
      "The build changed README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );
    git(proj, ["checkout", "HEAD", "--", "README.md"]);
    expect(readFileSync(join(proj, "README.md"), "utf-8")).toBe(ASKED);
  });

  test("a file the build changed before the pause and they edited while paused is named as before", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    approvesPlan(proj);
    write(proj, { "README.md": "# The app's own\n" });
    parks(proj);
    agentWrites(proj, "README.md", "# The app's own\n\nPrices are kept in cents.\n");
    resumes(proj);
    expect(next(proj).kind).toBe("run-stage");
    expect(said(openGate(proj))).toContain(
      "The build changed README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );
  });

  test("a file they edited while paused that the build then deletes keeps the line a deleted file has", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(proj);
    agentWrites(proj, "README.md", ASKED);
    resumes(proj);
    approvesPlan(proj);
    unlinkSync(join(proj, "README.md"));
    expect(said(openGate(proj))).toContain(
      "The build deleted README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );
  });

  test("paused twice with no resume between: the edit after the first pause is not named", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(proj);
    agentWrites(proj, "README.md", ASKED);
    parks(proj);
    resumes(proj);
    approvesPlan(proj);
    expect(said(openGate(proj))).not.toContain("README.md");
  });

  test("the build's own change before or after their pause is still named with its way back", () => {
    const after = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(after);
    resumes(after);
    approvesPlan(after);
    write(after, { "README.md": "# The app's own\n" });
    expect(said(openGate(after))).toContain(
      "The build changed README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );

    const before = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    approvesPlan(before);
    write(before, { "README.md": "# The app's own\n" });
    parks(before);
    resumes(before);
    expect(next(before).kind).toBe("run-stage");
    expect(said(openGate(before))).toContain(
      "The build changed README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );
  });

  test("approving Code Generation and pausing in the same reply takes no listing of a pause", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    approvesPlan(proj);
    openGate(proj);
    expect(reply(proj, "Approve, and let's stop here for today", CHAT_A).status).toBe(0);
    const approved = runNamed(proj,
      "bun .claude/tools/aidlc.ts engine orchestrate report --stage code-generation --result approved --user-input Approve --park", PERSON);
    expect(approved.status, `${approved.stdout}${approved.stderr}`).toBe(0);
    expect(readFileSync(seededStateFile(proj), "utf-8")).toContain("- **Parked By**: person");
    expect(pauseListings(proj)).toEqual([]);
  });

  test("on a park the agent made on its own, an edit is named as before", () => {
    const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README } });
    parks(proj, false);
    agentWrites(proj, "README.md", ASKED);
    resumes(proj);
    approvesPlan(proj);
    expect(said(openGate(proj))).toContain(
      "The build changed README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );
    expect(pauseListings(proj)).toEqual([]);
  });

  test("with the pause's listing gone or unreadable, the edit is named as before and the build's own change still is", () => {
    for (const lose of ["gone", "unreadable"] as const) {
      const proj = atBuild({ git: true, planApproval: "on", brought: { "README.md": README, LICENSE } });
      parks(proj);
      agentWrites(proj, "README.md", ASKED);
      resumes(proj);
      approvesPlan(proj);
      write(proj, { LICENSE: "MIT, 2026\n" });
      const listings = pauseListings(proj);
      expect(listings, lose).toHaveLength(1);
      if (lose === "gone") unlinkSync(listings[0]);
      else writeFileSync(listings[0], "not a listing\n", "utf-8");
      expect(said(openGate(proj)), lose).toContain(
        "The build changed LICENSE and README.md, files you had before this work started. " +
          "To put them back, run `git checkout HEAD -- LICENSE README.md`.",
      );
    }
  });

  test("Unit by Unit: an edit while paused during alpha's Code Generation is not named at alpha's checkpoint", () => {
    const p = checkpointProject();
    recordCommand(p);
    git(p, ["init", "-q"]);
    git(p, ["add", "--", "README.md"]);
    git(p, ["commit", "-qm", "the person's files"]);
    // A pause before alpha's Code Generation is not one in Code Generation: nothing is taken for it.
    parks(p);
    resumes(p);
    expect(pauseListings(p)).toEqual([]);
    cover(p, "alpha", UNIT_STAGES.filter((stage) => stage !== "code-generation"));
    unitStep(p, "alpha");
    parks(p);
    agentWrites(p, "README.md", ASKED);
    resumes(p);
    cover(p, "alpha", ["code-generation"]);
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    expect(askCheckpoint(p, "alpha").changed_files).toBeUndefined();
  });

  test("Unit by Unit: paused twice during alpha's Code Generation, an edit after the first pause is not named", () => {
    const p = checkpointProject();
    recordCommand(p);
    git(p, ["init", "-q"]);
    git(p, ["add", "--", "README.md"]);
    git(p, ["commit", "-qm", "the person's files"]);
    cover(p, "alpha", UNIT_STAGES.filter((stage) => stage !== "code-generation"));
    unitStep(p, "alpha");
    parks(p);
    agentWrites(p, "README.md", ASKED);
    parks(p);
    resumes(p);
    cover(p, "alpha", ["code-generation"]);
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    expect(askCheckpoint(p, "alpha").changed_files).toBeUndefined();
  });
});

// An early start the person switched onto during Code Generation, after its
// first step: the dependency changed README.md on its branch, and the build
// changed PERSONAL.md, a file the person had. The gate's line is about the
// build's own change only.
describe("the brought files an early start's build changed", () => {
  test("are the build's own changes, never the dependency's change to a file the person had", () => {
    const build = teammateTakes({ early: true, uncommitted: true });
    driveCodeGeneration(build, () => {
      git(build.code, ["switch", "-q", build.unit]);
      writeFileSync(join(build.code, "PERSONAL.md"), "changed by the build\n");
    });
    const changed = broughtFilesChanged(build.dana, readFileSync(join(build.record, "aidlc-state.md"), "utf-8"), build.unit);
    expect(changed?.files.map((file) => file.path)).toEqual(["PERSONAL.md"]);
  });
});

// After a git pull, a teammate's files are not the build's change. The
// person's project is a clone whose branch tracks a branch of a team remote (a
// bare repository here), and a teammate pushes to that branch from a clone of
// their own; the person runs a plain git pull while the build is open.
const WEB = { "web/app.js": "render();\n", "web/index.html": "<html></html>\n", "web/styles.css": "body {}\n" };
const MOVED_README = `${README}\nThe web page now lives in its own repository.\n`;
const MOVE = { web: null, "README.md": MOVED_README };

// The team remote the project's branch tracks, and a teammate's clone of it.
function tracked(proj: string): string {
  const remote = `${proj}-origin.git`;
  const mate = `${proj}-mate`;
  created.push(remote, mate);
  git(proj, ["init", "-q", "--bare", remote]);
  git(proj, ["remote", "add", "origin", remote]);
  git(proj, ["push", "-q", "-u", "origin", "HEAD"]);
  const branch = git(proj, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  git(proj, ["clone", "-q", "-b", branch, remote, mate]);
  return mate;
}

// A teammate's commit, pushed to the team's branch: each file written, or removed when null.
function teammatePushes(mate: string, files: Record<string, string | null>): void {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) git(mate, ["rm", "-q", "-r", "--", path]);
    else write(mate, { [path]: text });
  }
  git(mate, ["add", "-A"]);
  git(mate, ["commit", "-qm", "a teammate's change"]);
  git(mate, ["push", "-q"]);
}

const pull = (proj: string): string => git(proj, ["pull", "-q", "--no-rebase"]);
const short = (proj: string, rev = "HEAD"): string => git(proj, ["rev-parse", "--short", rev]).trim();

describe("t-gate-says-replaced-files after a git pull", () => {
  for (const policy of ["off", "relaxed", "strict"] as const) {
    test(`${policy}: a teammate's move of web/ and README change, pulled during the build, are not named`, () => {
      const proj = atBuild({ type: "Brownfield", policy, git: true, brought: { "README.md": README, ...WEB } });
      teammatePushes(tracked(proj), MOVE);
      pull(proj);
      expect(said(openGate(proj))).not.toContain("you had before this work started");
    });
  }

  test("a file the teammate and the build both changed is named, and its way back keeps the teammate's change", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README } });
    const theirs = `${README}\nThe teammate's line.\n`;
    teammatePushes(tracked(proj), { "README.md": theirs });
    pull(proj);
    write(proj, { "README.md": `${theirs}The build's line.\n` });
    expect(said(openGate(proj))).toContain(
      "The build changed README.md, a file you had before this work started. To put it back, run `git checkout HEAD -- README.md`.",
    );
    git(proj, ["checkout", "HEAD", "--", "README.md"]);
    expect(readFileSync(join(proj, "README.md"), "utf-8")).toBe(theirs);
  });

  test("a file of the person's the build deleted, never committed, is still named beside a pull", () => {
    const proj = atBuild({
      type: "Brownfield", git: true, brought: { "README.md": README, ...WEB, "NOTES.md": "my notes\n" }, uncommitted: ["NOTES.md"],
    });
    teammatePushes(tracked(proj), MOVE);
    pull(proj);
    unlinkSync(join(proj, "NOTES.md"));
    expect(said(openGate(proj))).toContain(
      "The build deleted NOTES.md, a file you had before this work started. There is no committed copy to put back.",
    );
  });

  test("the person's uncommitted edit, put back to the committed copy, is still named beside a pull", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, ...WEB }, later: { "README.md": `${README}My edit.\n` } });
    teammatePushes(tracked(proj), { web: null });
    pull(proj);
    git(proj, ["checkout", "--", "README.md"]);
    expect(said(openGate(proj))).toContain(
      "The build changed README.md, a file you had before this work started. There is no committed copy to put back.",
    );
  });

  test("a checkout that writes line endings as CRLF: the pulled files are not named", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, ...WEB } });
    const mate = tracked(proj);
    git(proj, ["config", "core.autocrlf", "true"]);
    teammatePushes(mate, MOVE);
    pull(proj);
    expect(readFileSync(join(proj, "README.md"), "utf-8")).toContain("\r\n");
    expect(said(openGate(proj))).not.toContain("you had before this work started");
  });

  test("a project in a folder of its repository: the pulled files are not named", () => {
    const proj = atBuild({ type: "Brownfield", folder: true, git: true, brought: { "README.md": README, ...WEB } });
    teammatePushes(tracked(proj), { "shop/web": null, "shop/README.md": MOVED_README });
    pull(proj);
    expect(said(openGate(proj))).not.toContain("you had before this work started");
  });

  test("fetched and not merged: the build's own README change keeps its way back at HEAD, and its own deletion is named", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, ...WEB } });
    teammatePushes(tracked(proj), MOVE);
    git(proj, ["fetch", "-q"]);
    write(proj, { "README.md": "# The build's own\n" });
    unlinkSync(join(proj, "web", "app.js"));
    expect(said(openGate(proj))).toContain(
      "The build changed README.md and deleted web/app.js, files you had before this work started. " +
        "To put them back, run `git checkout HEAD -- web/app.js README.md`.",
    );
  });

  test("the person's own commit of their README edit, not pushed, is named as before", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README } });
    tracked(proj);
    const theirs = short(proj);
    write(proj, { "README.md": `${README}My own edit.\n` });
    git(proj, ["commit", "-qam", "my edit"]);
    expect(said(openGate(proj))).toContain(`To put it back, run \`git checkout ${theirs} -- README.md\`.`);
  });

  test("the build's own README commit is named until it is pushed to the branch the person's branch tracks", () => {
    const local = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README } });
    tracked(local);
    const first = short(local);
    write(local, { "README.md": "# The app's own\n" });
    git(local, ["commit", "-qam", "the build"]);
    expect(said(openGate(local))).toContain(`To put it back, run \`git checkout ${first} -- README.md\`.`);
    const pushed = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README } });
    tracked(pushed);
    write(pushed, { "README.md": "# The app's own\n" });
    git(pushed, ["commit", "-qam", "the build"]);
    git(pushed, ["push", "-q"]);
    expect(said(openGate(pushed))).not.toContain("you had before this work started");
  });

  test("with no branch to compare (a detached head) or one git cannot read, the pulled files are named as before", () => {
    for (const how of ["detached", "unreadable"] as const) {
      const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, ...WEB } });
      const mate = tracked(proj);
      const first = short(proj);
      teammatePushes(mate, MOVE);
      pull(proj);
      if (how === "detached") git(proj, ["checkout", "-q", "--detach"]);
      else {
        const branch = git(proj, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
        writeFileSync(join(proj, ".git", "refs", "remotes", "origin", branch), `${"1".repeat(40)}\n`);
      }
      expect(said(openGate(proj)), how).toContain(
        "The build changed README.md and deleted web/app.js, web/index.html and web/styles.css, files you had before this work " +
          `started. To put them back, run \`git checkout ${first} -- web/app.js web/index.html web/styles.css README.md\`.`,
      );
    }
  });

  test("a branch whose files git cannot list: the build's own deletion keeps its way back", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, LICENSE: "MIT\n", "docs/guide.md": "a guide\n" } });
    tracked(proj);
    // One folder of the commit can no longer be read, so git cannot list the branch's files.
    const docs = git(proj, ["rev-parse", "HEAD:docs"]).trim();
    const object = join(proj, ".git", "objects", docs.slice(0, 2), docs.slice(2));
    // git keeps its objects read-only, and Windows deletes no read-only file.
    chmodSync(object, 0o644);
    unlinkSync(object);
    unlinkSync(join(proj, "LICENSE"));
    expect(said(openGate(proj))).toContain(
      "The build deleted LICENSE, a file you had before this work started. To put it back, run `git checkout HEAD -- LICENSE`.",
    );
  });

  test("a pulled file saved again unchanged is not named, and asking writes nothing in git's index", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, ...WEB } });
    teammatePushes(tracked(proj), MOVE);
    pull(proj);
    // A formatter rewrote the file with the same bytes: only its time changed.
    utimesSync(join(proj, "README.md"), new Date("2030-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"));
    const index = (): string => createHash("sha256").update(readFileSync(join(proj, ".git", "index"))).digest("hex");
    const before = index();
    expect(said(openGate(proj))).not.toContain("you had before this work started");
    expect(index()).toBe(before);
  });

  test("a file the teammate deleted and the build wrote again is named, and its way back is the copy the person had", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README, "docs/guide.md": "the guide\n" } });
    const mate = tracked(proj);
    const first = short(proj);
    teammatePushes(mate, { "docs/guide.md": null });
    pull(proj);
    write(proj, { "docs/guide.md": "the build's guide\n" });
    expect(said(openGate(proj))).toContain(
      `The build changed docs/guide.md, a file you had before this work started. To put it back, run \`git checkout ${first} -- docs/guide.md\`.`,
    );
  });

  test("with no pull, a file git no longer tracks, kept as last committed and changed by the build, keeps its way back", () => {
    const proj = atBuild({
      type: "Brownfield", git: true, brought: { "README.md": README, "docs/notes.md": "the old notes\n" }, untracked: ["docs/notes.md"],
    });
    tracked(proj);
    const held = short(proj, "HEAD~1");
    write(proj, { "docs/notes.md": "the build's notes\n" });
    expect(said(openGate(proj))).toContain(
      `The build changed docs/notes.md, a file you had before this work started. To put it back, run \`git checkout ${held} -- docs/notes.md\`.`,
    );
  });

  test("checkpoints: a teammate's README change pulled during a Unit's build is not named at its checkpoint", () => {
    const p = unitsProject(false);
    const mate = tracked(p);
    recordCommand(p);
    unitStep(p, "alpha");
    teammatePushes(mate, { "README.md": `${README}\nThe teammate's line.\n` });
    pull(p);
    unitBuild(p, "alpha", {}, false);
    expect((next(p) as { construction_checkpoint?: { unit: string } }).construction_checkpoint?.unit).toBe("alpha");
    const asked = askCheckpoint(p, "alpha");
    expect(asked.changed_files, JSON.stringify(asked)).toBeUndefined();
  });

  for (const policy of ["off", "strict"] as const) {
    test(`${policy}: a teammate's move of the web submodule, pulled and updated during the build, is not named`, () => {
      const proj = atBuild({ type: "Brownfield", policy, git: true, brought: { "README.md": README }, web: WEB_PAGE });
      teammateMovesWeb(tracked(proj), { "app.js": "render(wishlist);\n", "README.md": "# web\n\nA wishlist.\n" });
      pullAndUpdate(proj);
      expect(said(openGate(proj))).not.toContain("you had before this work started");
    });
  }

  test("beside a teammate's move of the web submodule, the build's own change inside it is named", () => {
    const proj = atBuild({ type: "Brownfield", git: true, brought: { "README.md": README }, web: WEB_PAGE });
    teammateMovesWeb(tracked(proj), { "app.js": "render(wishlist);\n" });
    pullAndUpdate(proj);
    write(proj, { "web/README.md": "# web\n\nThe build's line.\n" });
    expect(said(openGate(proj))).toContain(
      "The build changed web/README.md, a file you had before this work started. There is no committed copy to put back.",
    );
  });
});

const WEB_PAGE = { "app.js": "render();\n", "index.html": "<html></html>\n", "README.md": "# web\n" };

// A teammate's commit in the web submodule, pushed to web's own remote, and the shop's pointer moved to it and pushed.
function teammateMovesWeb(mate: string, files: Record<string, string>): void {
  git(mate, ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]);
  const web = join(mate, "web");
  write(web, files);
  git(web, ["commit", "-qam", "the wishlist"]);
  const branch = git(web, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).trim().replace(/^origin\//, "");
  git(web, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  git(mate, ["add", "--", "web"]);
  git(mate, ["commit", "-qm", "web moved on"]);
  git(mate, ["push", "-q"]);
}

function pullAndUpdate(proj: string): void {
  pull(proj);
  git(proj, ["-c", "protocol.file.allow=always", "submodule", "update", "-q"]);
}
