// covers: function:enclosingProjectDir, function:isAidlcProjectFolder, function:moduleProjectDir, file:tools/aidlc.ts
// covers: function:separateParentProject, function:separateParentProjectLine, file:tools/aidlc-separate-project.ts, file:tools/aidlc-doctor.ts
// An AI-DLC command the agent runs from a folder inside the person's workspace
// that is not a project of its own (a code repo cloned beside `aidlc/`, a
// plain subfolder) acts on the workspace, as from its root: the decision is
// recorded there and nothing of AI-DLC's lands in the code repo (#3770: a
// field check on 2.11.3 left `aidlc/.aidlc-sessions/` in the repo and told the
// agent "No active workflow is selected"). The dispatcher runs from a copy of
// the engine whose own path names no project, as the compiled engine's payload
// does, and from a compiled build. A folder that is a project of its own (set
// up, records, a Unit worktree AI-DLC made), a project named by flag or env,
// `aidlc config`, the copy channel (its path names its project) and a workspace
// holding AI-DLC's own machine folders keep the folder they had.
//
// Doctor keeps the folder it ran in, and says when a repo below another
// AI-DLC project is not listed by it (#4410: doctor in a repo cloned under an
// earlier project's folder listed that folder's problems, and the agent went
// to work in the earlier project). The repo may be one of the project's repos
// not named yet, so the line offers both ways. A project with no intents yet,
// a repo the project names in repos.json or in an intent's repos, a plain
// folder of the project and a repo set up with AI-DLC of its own say nothing.
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { enclosingProjectDir, isAidlcProjectFolder } from "../../core/tools/aidlc-runtime-paths.ts";
import { readAllAuditShards } from "../../core/tools/aidlc-lib.ts";
import { separateParentProject, separateParentProjectLine } from "../../core/tools/aidlc-separate-project.ts";
import {
  cleanupTestProject, createTestProject, REPO_ROOT, seedAidlcMemory, seedStateFile, seedWorkspaceShell,
} from "../harness/fixtures.ts";
import { cleanupCheckpointFixtures, fixture, prepare, wt } from "../harness/swarm-checkpoint.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const CLAUDE_TREE = join(REPO_ROOT, "dist", "claude", ".claude");
const SESSION = "6b0c3f7e-1d2a-4c5b-9e8f-0a1b2c3d4e5f";
const QUESTION = "How would you like to answer the questions?";
const ENGINE_HOME = mkdtempSync(join(tmpdir(), "aidlc-ecr-engine-"));
const DISPATCHER = join(ENGINE_HOME, "engine", "tools", "aidlc.ts");
const made: string[] = [ENGINE_HOME];

beforeAll(() => {
  cpSync(CLAUDE_TREE, join(ENGINE_HOME, "engine"), { recursive: true });
});

afterAll(() => {
  for (const dir of made) cleanupTestProject(dir);
});

function git(dir: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
  expect(r.status, r.stderr).toBe(0);
}

// A workspace set up with AI-DLC (its install and its records, one active
// piece of work), the way `aidlc config` leaves it.
function workspace(): string {
  const hub = createTestProject();
  made.push(hub);
  seedAidlcMemory(hub);
  seedStateFile(hub, "state-brownfield-feature.md");
  cpSync(CLAUDE_TREE, join(hub, ".claude"), { recursive: true });
  return hub;
}

// A code repo of the person's: its own git and a project file, nothing of AI-DLC's.
function codeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  writeFileSync(join(dir, "package.json"), '{ "name": "svc" }\n');
  return dir;
}

// The environment of an agent's shell: no project named by the host.
function agentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_SESSION_OVERRIDE: SESSION, ...extra };
  for (const name of [
    "AIDLC_PROJECT_DIR", "CLAUDE_PROJECT_DIR", "KIRO_PROJECT_DIR", "AIDLC_RUNTIME_PROJECT_DIR", "AIDLC_HARNESS_DIR",
    "AIDLC_HARNESS_NAME", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "AIDLC_SESSION_OVERRIDE_SOURCE",
  ]) {
    if (!(name in extra)) delete env[name];
  }
  return env;
}

function decide(command: string[], cwd: string, env = agentEnv()) {
  const r = spawnSync(command[0], [
    ...command.slice(1), "engine", "log", "decision", "--stage", "requirements-analysis",
    "--decision", QUESTION, "--options", "Guide me,Edit the file,Chat", "--question-kind", "answer-mode",
  ], { cwd, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const fromEngine = (cwd: string, env?: NodeJS.ProcessEnv) => decide([process.execPath, DISPATCHER], cwd, env);
const recorded = (project: string) => readAllAuditShards(project).includes(QUESTION);

describe("t-engine-from-code-repo: the folder a project-required command acts on", () => {
  test("a decision recorded from a code repo of the workspace lands in the workspace", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    const r = fromEngine(svc);
    expect(r.status, r.out).toBe(0);
    expect(recorded(hub)).toBe(true);
    expect(existsSync(join(svc, "aidlc"))).toBe(false);
  });

  test("the same two levels down, from a repo under src/", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "src", "svc"));
    const r = fromEngine(svc);
    expect(r.status, r.out).toBe(0);
    expect(recorded(hub)).toBe(true);
    expect(existsSync(join(svc, "aidlc"))).toBe(false);
  });

  test("a code repo still holding the session folder an earlier run left is not a project", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    mkdirSync(join(svc, "aidlc", ".aidlc-sessions"), { recursive: true });
    writeFileSync(join(svc, "aidlc", ".aidlc-sessions", `${SESSION}.binding.json`),
      '{"space":"default","intent":null,"boundAt":"2026-11-11T01:29:12Z","source":"none"}\n');
    const r = fromEngine(svc);
    expect(r.status, r.out).toBe(0);
    expect(recorded(hub)).toBe(true);
    expect(readdirSync(join(svc, "aidlc", ".aidlc-sessions"))).toEqual([`${SESSION}.binding.json`]);
  });

  test("a plain folder of the workspace acts on the workspace", () => {
    const hub = workspace();
    const docs = join(hub, "docs");
    mkdirSync(docs);
    const r = fromEngine(docs);
    expect(r.status, r.out).toBe(0);
    expect(recorded(hub)).toBe(true);
    expect(existsSync(join(docs, "aidlc"))).toBe(false);
  });

  test("a project the command or the host names wins", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    for (const env of [agentEnv({ CLAUDE_PROJECT_DIR: svc }), agentEnv({ AIDLC_PROJECT_DIR: svc })]) {
      fromEngine(svc, env);
      expect(recorded(hub)).toBe(false);
    }
    decide([process.execPath, DISPATCHER, "--project-dir", svc], hub);
    expect(recorded(hub)).toBe(false);
  });

  test("aidlc config from a code repo of the workspace still plans that repo", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    const r = spawnSync(process.execPath, [
      DISPATCHER, "config", "--harness", "claude", "--mcp", "none", "--dry-run",
      "--from", join(REPO_ROOT, "dist-release", "claude"),
    ], { cwd: svc, env: agentEnv(), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain(`config plan for ${svc}:`);
  });

  test("the copy channel's own tool acts on the project its path names", () => {
    const hub = workspace();
    const other = createTestProject();
    made.push(other);
    const otherSvc = codeRepo(join(other, "svc"));
    const r = decide([process.execPath, join(hub, ".claude", "tools", "aidlc.ts")], otherSvc);
    expect(r.status, r.out).toBe(0);
    expect(recorded(hub)).toBe(true);
    expect(recorded(other)).toBe(false);
  });

  test("a workspace holding AI-DLC's own machine folder is not taken for the repo's project", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    const r = fromEngine(svc, agentEnv({ AIDLC_INSTALL_ROOT: join(hub, ".machine", "aidlc") }));
    expect(r.out).not.toMatch(/can't run in|machine install or command directory/);
    expect(recorded(hub)).toBe(false);
  });
});

describe("t-engine-from-code-repo: enclosingProjectDir", () => {
  test("a folder below a project that is not one itself names that project; a project names none", () => {
    const hub = workspace();
    expect(isAidlcProjectFolder(hub)).toBe(true);
    expect(enclosingProjectDir(hub)).toBeNull();
    // The walk names the folder in this platform's own spelling.
    expect(enclosingProjectDir(codeRepo(join(hub, "svc")))).toBe(resolve(hub));
    expect(enclosingProjectDir(codeRepo(join(hub, "src", "a")))).toBe(resolve(hub));
    const record = join(hub, "aidlc", "spaces", "default", "intents", "x");
    mkdirSync(record, { recursive: true });
    expect(enclosingProjectDir(record)).toBe(resolve(hub));
  });

  test("records, an install or a Unit worktree of its own make a folder its own project", () => {
    const hub = workspace();
    const records = codeRepo(join(hub, "records"));
    mkdirSync(join(records, "aidlc", "spaces"), { recursive: true });
    expect(enclosingProjectDir(records)).toBeNull();
    const installed = codeRepo(join(hub, "installed"));
    cpSync(CLAUDE_TREE, join(installed, ".claude"), { recursive: true });
    expect(enclosingProjectDir(installed)).toBeNull();
    const bolt = join(hub, ".aidlc", "worktrees", "intent-1234abcd", "bolt-alpha");
    mkdirSync(join(bolt, ".aidlc"), { recursive: true });
    writeFileSync(join(bolt, ".aidlc", "worktree-meta.json"), '{"swarmUnit":"alpha"}\n');
    expect(isAidlcProjectFolder(bolt)).toBe(true);
    expect(enclosingProjectDir(bolt)).toBeNull();
    mkdirSync(join(bolt, "src"));
    expect(enclosingProjectDir(join(bolt, "src"))).toBe(resolve(bolt));
  });

  test("a folder in no project names none", () => {
    const base = mkdtempSync(join(tmpdir(), "aidlc-enclosing-"));
    made.push(base);
    expect(enclosingProjectDir(codeRepo(join(base, "lone", "svc")))).toBeNull();
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a folder it cannot read on the way up ends the walk",
    () => {
      const hub = workspace();
      const locked = join(hub, "locked");
      const svc = codeRepo(join(locked, "svc"));
      chmodSync(locked, 0o311);
      try {
        expect(enclosingProjectDir(svc)).toBeNull();
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );
});

// The line doctor prints for a folder below `hub`, a project with one intent.
const separateLine = (hub: string) =>
  `This folder is not set up for AI-DLC. The AI-DLC project at ${resolve(hub)} (1 intent) is above it ` +
  "and does not list this repo.";
const NOT_LISTED = "and does not list this repo.";

function doctor(cwd: string, args: string[] = []) {
  const r = spawnSync(process.execPath, [DISPATCHER, "doctor", ...args], {
    cwd, env: agentEnv(), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return `${r.stdout}\n${r.stderr}`;
}

// The workspace's one intent names `repos`, as a set found or named does.
function intentNames(hub: string, repos: string[]): void {
  const registry = join(hub, "aidlc", "spaces", "default", "intents", "intents.json");
  const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<Record<string, unknown>>;
  writeFileSync(registry, `${JSON.stringify(rows.map((row) => ({ ...row, repos })), null, 2)}\n`);
}

describe("t-engine-from-code-repo: a separate project above (#4410)", () => {
  test("doctor in a repo below another project that does not list it says so, in text and in --json", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    expect(separateParentProject(svc)).toEqual({ dir: resolve(hub), intents: 1 });
    const out = doctor(svc);
    expect(out).toContain(separateLine(hub));
    expect(out).toContain(`If this repo is part of that project, work from ${resolve(hub)}; `);
    expect(out).toContain("if it is a project of its own, run `");
    const json = JSON.parse(doctor(svc, ["--json"]).trim().split("\n")[0]) as { data: { notes?: string[] } };
    expect(json.data.notes?.some((note) => note.startsWith(separateLine(hub)))).toBe(true);
    // A folder deeper in that repo is no part of the project either.
    mkdirSync(join(svc, "src"));
    expect(doctor(join(svc, "src"))).toContain(separateLine(hub));
  });

  test("doctor in the project, in a plain folder of it, and in a repo set up of its own names no separate project", () => {
    const hub = workspace();
    const docs = join(hub, "docs", "deep");
    mkdirSync(docs, { recursive: true });
    const own = codeRepo(join(hub, "own"));
    seedWorkspaceShell(own);
    seedStateFile(own, "state-brownfield-feature.md");
    cpSync(CLAUDE_TREE, join(own, ".claude"), { recursive: true });
    for (const dir of [hub, docs, own]) {
      expect(separateParentProject(dir)).toBeNull();
      expect(doctor(dir)).not.toContain(NOT_LISTED);
    }
  });

  test("a repo the workspace names in repos.json or in an intent's repos is part of it", () => {
    const hub = workspace();
    const listed = codeRepo(join(hub, "listed"));
    const elsewhere = codeRepo(join(hub, "src", "billing"));
    const worked = codeRepo(join(hub, "worked"));
    const other = codeRepo(join(hub, "other"));
    writeFileSync(join(hub, "aidlc", "repos.json"),
      `${JSON.stringify({ repos: [{ name: "listed" }, { name: "billing", path: "src/billing" }] })}\n`);
    intentNames(hub, ["worked"]);
    mkdirSync(join(elsewhere, "pkg"));
    for (const dir of [listed, elsewhere, join(elsewhere, "pkg"), worked]) expect(separateParentProject(dir)).toBeNull();
    // A submodule-like repo inside a named repo belongs to it.
    expect(separateParentProject(codeRepo(join(listed, "vendor", "lib")))).toBeNull();
    expect(separateParentProject(other)).toEqual({ dir: resolve(hub), intents: 1 });
    expect(doctor(worked)).not.toContain(NOT_LISTED);
  });

  test("a checkout whose git folder is in the project, a Unit's folder, or records it cannot read name none", () => {
    const hub = workspace();
    git(hub, ["init", "-q"]);
    git(hub, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "start"]);
    // A linked worktree of the project's own repo, and one of a repo elsewhere.
    git(hub, ["worktree", "add", "-q", "--detach", join(hub, "feat")]);
    expect(separateParentProject(join(hub, "feat"))).toBeNull();
    const base = mkdtempSync(join(tmpdir(), "aidlc-separate-"));
    made.push(base);
    const away = codeRepo(join(base, "away"));
    git(away, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "start"]);
    git(away, ["worktree", "add", "-q", "--detach", join(hub, "away-wt")]);
    expect(separateParentProject(join(hub, "away-wt"))).toEqual({ dir: resolve(hub), intents: 1 });
    // A Unit's folder being made, before its meta file is there.
    const unit = join(hub, ".aidlc", "worktrees", "intent-1234abcd", "bolt-alpha");
    mkdirSync(unit, { recursive: true });
    writeFileSync(join(unit, ".git"), `gitdir: ${join(base, "elsewhere")}\n`);
    expect(separateParentProject(unit)).toBeNull();
    // A repo list or intent registry it cannot read may name the repo.
    const svc = codeRepo(join(hub, "svc"));
    expect(separateParentProject(svc)).not.toBeNull();
    writeFileSync(join(hub, "aidlc", "repos.json"), "{ repos: [ {name: svc \n");
    expect(separateParentProject(svc)).toBeNull();
    writeFileSync(join(hub, "aidlc", "repos.json"), `${JSON.stringify({ repos: [{ name: "other" }] })}\n`);
    expect(separateParentProject(svc)).not.toBeNull();
    writeFileSync(join(hub, "aidlc", "spaces", "default", "intents", "intents.json"), "[ {broken\n");
    expect(separateParentProject(svc)).toBeNull();
  });

  test("a workspace with no intents yet names none of its repos, so doctor there says nothing of it", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    expect(separateParentProject(svc)).not.toBeNull();
    // A fresh workspace: an empty registry and no record folder.
    const intents = join(hub, "aidlc", "spaces", "default", "intents");
    rmSync(intents, { recursive: true, force: true });
    mkdirSync(intents, { recursive: true });
    writeFileSync(join(intents, "intents.json"), "[]\n");
    expect(isAidlcProjectFolder(hub)).toBe(true);
    expect(separateParentProject(svc)).toBeNull();
    expect(doctor(svc)).not.toContain(NOT_LISTED);
  });

  test("the line counts the intents and offers both ways", () => {
    const folder = resolve("/w/projects");
    expect(separateParentProjectLine({ dir: "/w/projects", intents: 2 }, "aidlc")).toBe(
      `This folder is not set up for AI-DLC. The AI-DLC project at ${folder} (2 intents) is above it ` +
        `and does not list this repo. If this repo is part of that project, work from ${folder}; ` +
        "if it is a project of its own, run `aidlc config` here.",
    );
  });

  test("a folder in no project, or below a workspace holding AI-DLC's machine folder, names none", () => {
    const base = mkdtempSync(join(tmpdir(), "aidlc-separate-"));
    made.push(base);
    expect(separateParentProject(codeRepo(join(base, "lone")))).toBeNull();
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    const previous = process.env.AIDLC_INSTALL_ROOT;
    process.env.AIDLC_INSTALL_ROOT = join(hub, ".machine", "aidlc");
    try {
      expect(separateParentProject(svc)).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.AIDLC_INSTALL_ROOT;
      else process.env.AIDLC_INSTALL_ROOT = previous;
    }
  });
});

describe("t-engine-from-code-repo: the compiled engine", () => {
  let binary: string;
  beforeAll(() => {
    const scratch = mkdtempSync(join(tmpdir(), "aidlc-ecr-"));
    made.push(scratch);
    binary = join(scratch, process.platform === "win32" ? "aidlc.exe" : "aidlc");
    const build = spawnSync(process.execPath, [
      "build", join(REPO_ROOT, "dist-release", "claude", ".claude", "tools", "aidlc.ts"), "--compile", "--outfile", binary,
    ], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
    expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
    cpSync(join(REPO_ROOT, "dist-release", "claude"), join(scratch, "runtime", "claude"), { recursive: true });
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("a decision the native engine records from a code repo of the workspace lands in the workspace", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    const r = decide([binary], svc);
    expect(r.status, r.out).toBe(0);
    expect(recorded(hub)).toBe(true);
    expect(existsSync(join(svc, "aidlc"))).toBe(false);
  });

  test("a repo set up with AI-DLC of its own keeps its own records", () => {
    const hub = workspace();
    const svc = codeRepo(join(hub, "svc"));
    seedWorkspaceShell(svc);
    seedAidlcMemory(svc);
    seedStateFile(svc, "state-brownfield-feature.md");
    cpSync(CLAUDE_TREE, join(svc, ".claude"), { recursive: true });
    const r = decide([binary], svc);
    expect(r.status, r.out).toBe(0);
    expect(recorded(svc)).toBe(true);
    expect(recorded(hub)).toBe(false);
  });
});

describe("t-engine-from-code-repo: a Unit's worktree", () => {
  afterAll(() => cleanupCheckpointFixtures());

  test("the conductor's command run in a Unit's worktree still gets orchestrate's own way back", () => {
    const pd = fixture();
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    const r = spawnSync(process.execPath, [DISPATCHER, "engine", "orchestrate", "next"], {
      cwd: wt(pd), env: agentEnv(), encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(`${r.stdout}\n${r.stderr}`).toContain("This ran in the folder AI-DLC made for Unit alpha's build");
  });
});
