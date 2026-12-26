// covers: file:core/hooks/aidlc-session-start.ts, function:moveReposManifestIntoAidlc, file:core/tools/aidlc-lifecycle.ts, file:core/tools/aidlc-plugin.ts
//
// After `aidlc update`, each project catches up the next time it is opened: a
// native install's hooks run the machine's release, so the first chat's start in
// a project whose harness files an earlier release wrote runs config's refresh
// for it, unattended, every recorded answer kept. The refresh leaves a tracked
// root repos.json where it is, nothing staged; the first reply asks once whether
// to commit the files git tracks that the refresh changed, with the list moved
// into aidlc/, as one commit of their own on the branch, saying how many under
// each folder (in a Unit's build too), and only that yes moves the list, so after
// a no their own next commit carries nothing of it; unattended, on no branch, or
// with a settings file that held the person's uncommitted words, it says so in
// one line for the person to commit instead, with no move; an untracked list
// moves silently, and a folder git does not track or a project not in git says
// nothing. A second start and a later `aidlc config` change nothing. A pinned
// project, a newer stamp, the status line and a tool call's hook are left alone.
// A plugin's sync that starts with the same chat writes the same files, so the
// refresh and a sync take turns on the sync's own lock: the refresh waits for
// it, without it leaves the files to the next start, and says that AI-DLC's
// files were updated only when they were.
// While a rebase, merge, cherry-pick or revert of the person's is stopped in the
// project, neither writes at a chat's start: git goes on, and a later start
// brings both in. A sync the person types runs all the same.
// The release comes through a served mirror, as an organisation's would; the
// project's hooks run through the shell Claude Code uses (Git Bash on Windows).

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireAuditLock, auditLockDir, releaseAuditLock } from "../../core/tools/aidlc-lib.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { keptRepliesSinceStageStart, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { readWorkspaceRepos, reposManifestPath } from "../../dist/claude/.claude/tools/aidlc-workspace-manifest.ts";
import { FIXTURES_DIR, REPO_ROOT, seededRecordDir, seededStateFile, seedWorkspaceShell } from "../harness/fixtures.ts";
import { gitBashPath, gitBashSkipReason } from "../harness/git-bash.ts";
import { serveReleaseFixture, writeReleaseFixture } from "../harness/release-fixture.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const SKIP_REASON = gitBashSkipReason();
const SESSION = "00000000-0000-4000-8000-00000000ca7c";

let root = "";
let shell = "";
let env: NodeJS.ProcessEnv = {};
let earlierTree = "";
let laterTree = "";
const timings: string[] = [];

function sh(cwd: string, command: string, input = "") {
  const r = spawnSync(shell, ["-c", command], {
    cwd,
    encoding: "utf-8",
    env,
    input,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}

function stampVersion(project: string): string {
  return (JSON.parse(readFileSync(join(project, ".claude", "tools", "data", "aidlc-stamp.json"), "utf-8")) as {
    frameworkVersion: string;
  }).frameworkVersion;
}

function shifted(version: string, by: -1 | 1): string {
  const [major, minor, patch] = version.split("-")[0].split(".").map(Number);
  if (by === 1) return `${major}.${minor}.${patch + 1}`;
  return patch > 0 ? `${major}.${minor}.${patch - 1}` : `${major}.${minor - 1}.0`;
}

// This release's native tree stamped as another release.
function stampedTree(version: string): string {
  const dir = realpathSync(mkdtempSync(join(root, "tree-")));
  cpSync(join(REPO_ROOT, "dist-release", "claude"), dir, { recursive: true });
  const stamp = join(dir, ".claude", "tools", "data", "aidlc-stamp.json");
  const value = JSON.parse(readFileSync(stamp, "utf-8")) as Record<string, unknown>;
  writeFileSync(stamp, `${JSON.stringify({ ...value, frameworkVersion: version }, null, 2)}\n`);
  // A second file that release wrote otherwise, so the refresh changes more than the stamp.
  const skill = join(dir, ".claude", "skills", "aidlc", "SKILL.md");
  writeFileSync(skill, `${readFileSync(skill, "utf-8")}\n<!-- ${version} -->\n`);
  // And its own settings.json, which config merges with the project's own.
  const settings = join(dir, ".claude", "settings.json");
  writeFileSync(settings, `${JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf-8")), companyAnnouncements: [`AI-DLC ${version}`] }, null, 2)}\n`);
  return dir;
}

// The Kiro tree (Kiro IDE, and Kiro CLI on v3) stamped one release back.
function kiroTreeBehind(): string {
  const tree = realpathSync(mkdtempSync(join(root, "kiro-tree-")));
  cpSync(join(REPO_ROOT, "dist-release", "kiro-ide"), tree, { recursive: true });
  const stamp = join(tree, ".kiro", "tools", "data", "aidlc-stamp.json");
  const value = JSON.parse(readFileSync(stamp, "utf-8")) as Record<string, unknown>;
  writeFileSync(stamp, `${JSON.stringify({ ...value, frameworkVersion: shifted(AIDLC_VERSION, -1) }, null, 2)}\n`);
  const skill = join(tree, ".kiro", "skills", "aidlc", "SKILL.md");
  writeFileSync(skill, `${readFileSync(skill, "utf-8")}\n<!-- ${shifted(AIDLC_VERSION, -1)} -->\n`);
  return tree;
}

// That tree with a work open in its project, all committed.
function kiroProjectBehind(): string {
  const tree = kiroTreeBehind();
  const dir = realpathSync(mkdtempSync(join(root, "kiro-project-")));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "lee"]);
  git(dir, ["config", "user.email", "lee@example.test"]);
  const configured = sh(dir, `aidlc config --project-dir "${dir.replaceAll("\\", "/")}" --harness kiro-ide --quiet --from "${tree.replaceAll("\\", "/")}"`);
  expect(configured.status, configured.stdout + configured.stderr).toBe(0);
  seedWorkspaceShell(dir);
  writeFileSync(seededStateFile(dir), readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8"));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "setup"]);
  return dir;
}

// A chat's first message as Kiro hands it to the project's prompt hook, with the real Kiro kept out whoever starts
// this file (the test marker, and Kiro's home inside the scratch root); `ide`, as Kiro IDE runs it.
function kiroFirstMessage(dir: string, prompt: string, ide: boolean): { status: number | null; stdout: string; stderr: string } {
  const registered = JSON.parse(readFileSync(join(dir, ".kiro", "hooks", "aidlc-record-human-turn.json"), "utf-8")) as {
    hooks: Array<{ action: { command: string } }>;
  };
  const saved = env;
  try {
    env = {
      ...env,
      AIDLC_TEST_NAME: env.AIDLC_TEST_NAME ?? "t-native-catch-up",
      KIRO_HOME: join(root, "kiro-home"),
      ...(ide ? { VSCODE_CODE_CACHE_PATH: join(root, "kiro-ide-user-data", "CachedData", "0") } : {}),
    };
    const payload = { hook_event_name: "UserPromptSubmit", session_id: `sess_${SESSION}`, cwd: dir, prompt };
    return sh(dir, registered.hooks[0].action.command, JSON.stringify(payload));
  } finally {
    env = saved;
  }
}

// Kiro IDE and Kiro CLI on v3 hand the agent 3,000 characters of a hook's output, their own note on the rest
// included (456 characters at the longest measured), so only the first 2,544 of what AI-DLC prints reach it.
const KIRO_KEEPS = 2544;

// A Claude Code project set up from `tree`, with a repo list, all committed
// (with `harnessCommitted: false`, all but .claude; with `git: false`, no git).
function project(
  tree: string,
  options: { tracked?: boolean; pin?: boolean; harnessCommitted?: boolean; git?: boolean; subfolder?: boolean } = {},
): string {
  // With `subfolder`, the project is a folder inside its repo, as in a monorepo.
  const repo = realpathSync(mkdtempSync(join(root, "project-")));
  const dir = options.subfolder ? join(repo, "app") : repo;
  if (options.subfolder) mkdirSync(dir);
  if (options.git === false) {
    const configured = sh(dir, `aidlc config --project-dir "${dir.replaceAll("\\", "/")}" --harness claude --mcp none --quiet --from "${tree.replaceAll("\\", "/")}"`);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    writeFileSync(join(dir, "repos.json"), `${JSON.stringify({ repos: [{ name: "billing" }] }, null, 2)}\n`);
    return dir;
  }
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "lee"]);
  git(repo, ["config", "user.email", "lee@example.test"]);
  const configured = sh(dir, `aidlc config --project-dir "$P" --harness claude --mcp none --quiet --from "$T"`.replace("$P", dir.replaceAll("\\", "/")).replace("$T", tree.replaceAll("\\", "/")));
  expect(configured.status, configured.stdout + configured.stderr).toBe(0);
  if (options.pin) {
    const pinned = sh(dir, `aidlc config --pin ${AIDLC_VERSION} --project-dir "${dir.replaceAll("\\", "/")}"`);
    expect(pinned.status, pinned.stdout + pinned.stderr).toBe(0);
  }
  git(dir, options.harnessCommitted === false ? ["add", "-A", "--", ".", ":!.claude"] : ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "setup"]);
  writeFileSync(join(dir, "repos.json"), `${JSON.stringify({ repos: [{ name: "billing" }] }, null, 2)}\n`);
  if (options.tracked !== false) {
    git(dir, ["add", "repos.json"]);
    git(dir, ["commit", "-q", "-m", "repo list"]);
  }
  return dir;
}

// The catch-up's line for what changed under .claude, as git now shows it, with the offer for later where the
// commit can run once their own git is ready. No move is said: none was made.
function catchUpSaid(dir: string, later = false): string {
  const n = git(dir, ["status", "--porcelain", "-uall", "--", ".claude"]).split("\n").filter(Boolean).length;
  const head = `AI-DLC updated its own files in this project to ${AIDLC_VERSION}: ${n} file${n === 1 ? "" : "s"} under .claude changed`;
  const line = `${head}. ${n === 1 ? "AI-DLC did not commit it." : "AI-DLC did not commit them."}`;
  return later ? `${line} Say when you want me to commit ${n === 1 ? "it" : "them"}.` : line;
}

// The catch-up's question: the update's own commit of the files the refresh changed, on the branch, with the list
// moved into aidlc/ by that commit when git tracks it at the root, with the drafted message after it.
function catchUpAsked(dir: string, moved = true, branch = "main"): string {
  const n = git(dir, ["status", "--porcelain", "-uall", "--", ".claude"]).split("\n").filter(Boolean).length;
  const files = `${n} file${n === 1 ? "" : "s"} under .claude`;
  return `AI-DLC updated its own files in this project to ${AIDLC_VERSION}: ${files} changed${moved ? ", and it now keeps repos.json in aidlc/" : ""}. ` +
    `Want me to commit them on ${branch}, as one commit of their own${moved ? ", and move repos.json into aidlc/ in that commit" : ""}? ` +
    `Nothing is pushed.${moved ? " Teammates need AI-DLC 2.12 or newer to find repos.json there." : ""} I'd use this commit message:`;
}

function hookCommand(dir: string, event: string): string {
  const settings = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf-8")) as {
    hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;
    statusLine?: { command?: string };
  };
  if (event === "statusLine") return settings.statusLine?.command ?? "";
  return settings.hooks?.[event]?.[0]?.hooks?.[0]?.command ?? "";
}

function sessionStart(
  dir: string,
  label: string,
  extra: Record<string, unknown> = {},
): { status: number | null; stdout: string; stderr: string } {
  const payload = { session_id: SESSION, transcript_path: join(dir, "t.jsonl"), cwd: dir, hook_event_name: "SessionStart", source: "startup", ...extra };
  const started = Date.now();
  const r = sh(dir, hookCommand(dir, "SessionStart"), JSON.stringify(payload));
  timings.push(`${label}: ${Date.now() - started} ms`);
  return r;
}

// The start hook, and what runs beside it, each left running while the test looks on.
function startBeside(dir: string, command: string, extra: NodeJS.ProcessEnv = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  const payload = { session_id: SESSION, transcript_path: join(dir, "t.jsonl"), cwd: dir, hook_event_name: "SessionStart", source: "startup" };
  const child = Bun.spawn([shell, "-c", command], {
    cwd: dir,
    env: { ...env, CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_PID: String(process.pid), ...extra },
    stdin: new Blob([JSON.stringify(payload)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then(([status, stdout, stderr]) => ({ status, stdout, stderr }));
}

const chatNoteWritten = async (dir: string): Promise<void> => {
  const note = join(dir, "aidlc", ".aidlc-engine", "sessions", `${SESSION}.binding.json`);
  for (const end = Date.now() + NATIVE_STARTUP_TIMEOUT_MS; !existsSync(note) && Date.now() < end;) await Bun.sleep(20);
};

// The lock a plugin's sync holds from its copy to its commit, as that sync takes it.
const SYNC_LOCK = "plugin-sync";
const holdSyncLock = (dir: string): boolean => acquireAuditLock(dir, 0, 100, SYNC_LOCK, SYNC_LOCK);
const letSyncLockGo = (dir: string): void => releaseAuditLock(dir, SYNC_LOCK, SYNC_LOCK);

beforeAll(async () => {
  if (SKIP_REASON !== null) return;
  shell = process.platform === "win32" ? gitBashPath() : "/bin/sh";
  root = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-catch-up-")));
  // This checkout's compiled engine is the release's own binary, so the
  // install verifies it as it would a published one and a pin can use it.
  const engine = join(root, process.platform === "win32" ? "aidlc-engine.exe" : "aidlc-engine");
  const built = spawnSync(process.execPath, [
    "build", join(REPO_ROOT, "dist-release", "claude", ".claude", "tools", "aidlc.ts"), "--compile", "--outfile", engine,
  ], { encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(built.status, built.stdout + built.stderr).toBe(0);
  const release = join(root, "release");
  mkdirSync(release);
  // opencode and Kiro beside claude: each session start run as its own hook runs it.
  writeReleaseFixture({
    root: release,
    repoRoot: REPO_ROOT,
    version: AIDLC_VERSION,
    binaryFrom: engine,
    distributions: ["claude", "opencode", "kiro-ide"],
  });
  const machine = join(root, "machine");
  const bin = join(machine, "bin");
  env = testGuardEnvironment(process.env, "production");
  for (const key of Object.keys(env)) {
    if (/^(?:AIDLC|CLAUDE|KIRO|CURSOR)_PROJECT_DIR$|^AIDLC_TEST_CONFIG_TTY$/i.test(key)) delete env[key];
  }
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env = {
    ...env,
    AIDLC_INSTALL_ROOT: machine,
    AIDLC_BIN_DIR: bin,
    AIDLC_GH_BIN: join(root, "no-gh", process.platform === "win32" ? "gh.exe" : "gh"),
    GIT_CONFIG_NOSYSTEM: "1",
    NO_COLOR: "1",
    [pathKey]: [bin, env[pathKey] ?? ""].join(process.platform === "win32" ? ";" : ":"),
  };
  // The organisation's mirror serves the release.
  const mirror = serveReleaseFixture(release);
  try {
    const child = Bun.spawn([
      process.execPath, join(REPO_ROOT, "core", "tools", "aidlc-lifecycle.ts"),
      "update", "--version", AIDLC_VERSION, "--release-base-url", mirror.baseUrl,
    ], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [status, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(status, out + err).toBe(0);
    expect(mirror.requests.length).toBeGreaterThan(0);
  } finally {
    mirror.stop();
  }
  earlierTree = stampedTree(shifted(AIDLC_VERSION, -1));
  laterTree = stampedTree(shifted(AIDLC_VERSION, 1));
});

afterAll(() => {
  if (timings.length > 0) console.log(`session start times: ${timings.join("; ")}`);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(SKIP_REASON !== null)("each project catches up the next time it is opened", () => {
  test("the first chat's start refreshes the files and offers the tracked list's move with them, staging nothing; after a no the next start and config change nothing, the person's own commit carries nothing of the list, and a later yes moves it", () => {
    const dir = project(earlierTree);
    expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    const first = sessionStart(dir, "catch-up");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    // One question for both: the files the refresh changed and the list's move, as one commit of their own.
    expect(first.stdout).toContain(catchUpAsked(dir));
    expect(first.stdout).toContain("ASK ONCE");
    // The message the commit carries: drafted first, said to nobody, in the update's own file, shown, the person's words replacing it.
    const file = `aidlc/.aidlc-engine/request-text/unit-record-message-update-${AIDLC_VERSION}.txt`;
    expect(readFileSync(join(dir, ...file.split("/")), "utf-8")).toBe(`Update AI-DLC to ${AIDLC_VERSION}\n`);
    expect(first.stdout).toContain(`over the message in \`${file}\``);
    expect(first.stdout).toContain("with the message from that file after it");
    expect(first.stdout).toContain("When they give their own commit message, write it to that file first");
    expect(first.stdout).toMatch(new RegExp(`On yes, run \`[^\`]* unit commit-record --update --commit-message-file ${file.replaceAll(".", "\\.")}\``));
    expect(first.stdout).not.toContain(catchUpSaid(dir));
    expect(catchUpAsked(dir)).not.toContain(": 1 file under");
    // Nothing is moved or staged before the person answers; the list is read where it is.
    expect(git(dir, ["diff", "--cached", "--name-only"])).toBe("");
    expect(git(dir, ["status", "--porcelain", "--", "repos.json", "aidlc/repos.json"])).toBe("");
    expect(existsSync(join(dir, "aidlc", "repos.json"))).toBe(false);
    // Recorded answers kept: --mcp none still writes no .mcp.json.
    expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
    const status = git(dir, ["status", "--porcelain", "--", ":!aidlc"]);
    const second = sessionStart(dir, "next start");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).not.toContain("repos.json");
    expect(second.stdout).not.toContain("AI-DLC updated its own files");
    expect(git(dir, ["status", "--porcelain", "--", ":!aidlc"])).toBe(status);
    const configured = sh(dir, `aidlc config --project-dir "${dir.replaceAll("\\", "/")}" --harness claude`);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    expect(configured.stdout).not.toContain("repos.json");
    expect(git(dir, ["status", "--porcelain", "--", ":!aidlc"])).toBe(status);
    // The person said no: their own next commit carries their file alone.
    writeFileSync(join(dir, "notes.md"), "Mine.\n");
    git(dir, ["add", "notes.md"]);
    git(dir, ["commit", "-q", "-m", "notes"]);
    expect(git(dir, ["show", "--name-only", "--format=", "HEAD"])).toBe("notes.md");
    // A yes later, in their words: the update's own commit moves the list with the files, once.
    const yes = sh(dir, `aidlc unit commit-record --update --commit-message-file ${file}`);
    expect(yes.status, yes.stdout + yes.stderr).toBe(0);
    expect(git(dir, ["show", "--name-status", "--format=", "HEAD", "--", "repos.json", "aidlc/repos.json"]))
      .toMatch(/^R\d*\trepos\.json\taidlc\/repos\.json$/);
    expect(git(dir, ["status", "--porcelain", "--", "repos.json", "aidlc/repos.json"])).toBe("");
    expect(git(dir, ["diff", "--cached", "--name-only"])).toBe("");
  });

  // Wherever no move is made (a no, which runs nothing, and every start that puts no question), the list a team
  // tracks stays where this release's one resolver reads it, with nothing staged.
  test("after a no, unattended, on no branch and in a pinned project, the list is read at the root", () => {
    const readAtRoot = (dir: string): void => {
      expect(reposManifestPath(dir)).toBe(join(dir, "repos.json"));
      expect(readWorkspaceRepos(dir).manifest?.repos.map((repo) => repo.name)).toEqual(["billing"]);
      expect(git(dir, ["diff", "--cached", "--name-only"])).toBe("");
    };
    const no = project(earlierTree);
    expect(sessionStart(no, "catch-up, then a no").stdout).toContain(catchUpAsked(no));
    readAtRoot(no);
    const unattended = project(earlierTree);
    const saved = env;
    env = { ...env, AIDLC_UNATTENDED: "1" };
    try {
      expect(sessionStart(unattended, "catch-up, unattended, tracked list").stdout).not.toContain("repos.json");
    } finally {
      env = saved;
    }
    readAtRoot(unattended);
    const detached = project(earlierTree);
    git(detached, ["checkout", "-q", "--detach"]);
    const away = sessionStart(detached, "catch-up, no branch, tracked list");
    expect(away.stdout).toContain(catchUpSaid(detached, true));
    expect(away.stdout).not.toContain("repos.json");
    readAtRoot(detached);
    const pinned = project(earlierTree, { pin: true });
    expect(sessionStart(pinned, "pinned, tracked list").status).toBe(0);
    readAtRoot(pinned);
  });

  test("an untracked list moves with nothing said of it; the files the refresh changed are offered", () => {
    const dir = project(earlierTree, { tracked: false });
    const first = sessionStart(dir, "catch-up, untracked list");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    expect(existsSync(join(dir, "aidlc", "repos.json"))).toBe(true);
    expect(first.stdout).not.toContain("repos.json");
    expect(first.stdout).toContain(catchUpAsked(dir, false));
  });

  // A release that adds a root file config writes new (AI-DLC's .gitattributes part): git shows it as an untracked
  // file at the root, which the offer names as AI-DLC's part and its yes commits with the rest.
  test("a release that adds AI-DLC's .gitattributes part: the first start names its part, and the yes commits the new file", () => {
    const tree = stampedTree(shifted(AIDLC_VERSION, -1));
    rmSync(join(tree, ".gitattributes"));
    rmSync(join(tree, ".claude", "tools", "data", "root-blocks", "gitattributes"));
    const descriptorPath = join(tree, ".claude", "tools", "data", "aidlc-projection.json");
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8")) as { rootIntegrations: Array<{ path: string }> };
    descriptor.rootIntegrations = descriptor.rootIntegrations.filter((integration) => integration.path !== ".gitattributes");
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`);
    const dir = project(tree, { tracked: false });
    expect(existsSync(join(dir, ".gitattributes"))).toBe(false);
    const first = sessionStart(dir, "catch-up, a new root file");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(readFileSync(join(dir, ".gitattributes"), "utf-8")).toStartWith("# BEGIN AI-DLC:gitattributes\n");
    const n = git(dir, ["status", "--porcelain", "-uall", "--", ".claude"]).split("\n").filter(Boolean).length;
    expect(first.stdout).toContain(
      `AI-DLC updated its own files in this project to ${AIDLC_VERSION}: ${n} files under .claude and its part of .gitattributes changed. ` +
        "Want me to commit them on main, as one commit of their own? Nothing is pushed. I'd use this commit message:",
    );
    const file = `aidlc/.aidlc-engine/request-text/unit-record-message-update-${AIDLC_VERSION}.txt`;
    const yes = sh(dir, `aidlc unit commit-record --update --commit-message-file ${file}`);
    expect(yes.status, yes.stdout + yes.stderr).toBe(0);
    expect(git(dir, ["show", "--name-only", "--format=", "HEAD"]).split("\n")).toContain(".gitattributes");
    expect(git(dir, ["status", "--porcelain", "--", ".gitattributes"])).toBe("");
  });

  // With work open at a stage's question, the reply to the update's question is that question's on the record, so
  // the next chat is handed none of it as a reply to the stage: live, the agent read the person's yes back to them
  // as their answer to the stage.
  test("with work open, the reply to the update's question is on record as that question's, and the next chat is handed no word of it", () => {
    const dir = project(earlierTree);
    seedWorkspaceShell(dir);
    writeFileSync(seededStateFile(dir), readFileSync(join(FIXTURES_DIR, "state-mid-inception.md"), "utf-8"));
    const stage = join(seededRecordDir(dir), "inception", "requirements-analysis");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "requirements-analysis-questions.md"),
      "# Requirements Questions\n\n## Question 1\n\nShould done tasks show a tick?\n\n[Answer]:\n");
    const first = sessionStart(dir, "catch-up, work open at a question");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(catchUpAsked(dir));
    for (const prompt of ["/aidlc", "yes"]) {
      const payload = { session_id: SESSION, transcript_path: join(dir, "t.jsonl"), cwd: dir, hook_event_name: "UserPromptSubmit", prompt };
      const said = sh(dir, hookCommand(dir, "UserPromptSubmit"), JSON.stringify(payload));
      expect(said.status, said.stdout + said.stderr).toBe(0);
    }
    const reply = readAuditShardEvents(dir).filter((row) => row.event === "HUMAN_TURN").at(-1);
    expect(reply?.block ?? "").toContain("**Open Question**: update-commit");
    expect(existsSync(join(seededRecordDir(dir), ".aidlc-engine", `update-commit-asked-${SESSION}.json`))).toBe(false);
    expect(keptRepliesSinceStageStart(dir, { stage: "requirements-analysis" })).toBeNull();
  });

  test("unattended or on no branch, today's line and no offer; a settings file that held their words is left and named", () => {
    const unattended = project(earlierTree);
    const saved = env;
    env = { ...env, AIDLC_UNATTENDED: "1" };
    try {
      const quiet = sessionStart(unattended, "catch-up, unattended");
      expect(quiet.stdout).toContain("TELL ONCE");
      expect(quiet.stdout).toContain(catchUpSaid(unattended));
      expect(quiet.stdout).not.toContain("repos.json");
      expect(existsSync(join(unattended, "repos.json"))).toBe(true);
      expect(git(unattended, ["diff", "--cached", "--name-only"])).toBe("");
      expect(quiet.stdout).not.toContain("Want me to commit");
      expect(quiet.stdout).not.toContain("Say when you want me to commit");
    } finally {
      env = saved;
    }
    const detached = project(earlierTree, { tracked: false });
    git(detached, ["checkout", "-q", "--detach"]);
    const away = sessionStart(detached, "catch-up, no branch");
    // Once HEAD is on a branch again the commit can run: the line says so, and the agent has the command for it.
    expect(away.stdout).toContain(catchUpSaid(detached, true));
    expect(away.stdout).toMatch(/When they ask for that commit, run `[^`]* unit commit-record --update` and tell them in plain words what it reports\./);
    expect(away.stdout).not.toContain("Want me to commit");
    const held = project(earlierTree, { tracked: false });
    const settings = join(held, ".claude", "settings.json");
    const value = JSON.parse(readFileSync(settings, "utf-8")) as { permissions?: { allow?: string[] } };
    writeFileSync(settings, `${JSON.stringify({ ...value, permissions: { ...value.permissions, allow: [...(value.permissions?.allow ?? []), "Bash(make test)"] } }, null, 2)}\n`);
    // The rest is offered; the settings file that held their words is named and left by the yes.
    const words = sessionStart(held, "catch-up, settings with their words");
    expect(words.stdout).toContain("Want me to commit them on main, as one commit of their own? Nothing is pushed. I'd leave " +
      ".claude/settings.json out, as I cannot be sure it holds only AI-DLC's changes: it is yours to look over and commit.");
    expect(words.stdout).toContain("unit commit-record --update --leave .claude/settings.json --commit-message-file");
  });

  // In a Unit's build the update's own commit is offered as anywhere, the list's move with it: none of its files is
  // the lead's record.
  test("in a checkout that builds a Unit, the files and the move are offered as one commit", () => {
    const dir = project(earlierTree);
    seedWorkspaceShell(dir);
    writeFileSync(seededStateFile(dir), readFileSync(join(FIXTURES_DIR, "state-construction.md"), "utf-8")
      .replace("- **Revision Count**: 0\n", "- **Revision Count**: 0\n- **Unit Build**: refunds\n"));
    const first = sessionStart(dir, "catch-up, a Unit's build");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(catchUpAsked(dir));
    expect(first.stdout).toContain("unit commit-record --update");
    // Said once, so it comes ahead of what every chat with work open hears.
    expect(first.stdout).toContain("ASK ONCE");
    expect(first.stdout).toContain("A BARE /aidlc re-entry");
    expect(first.stdout.indexOf("ASK ONCE")).toBeLessThan(first.stdout.indexOf("A BARE /aidlc re-entry"));
  });

  test("in a checkout that builds a Unit, the move alone is offered as one commit of its own", () => {
    const dir = project(earlierTree, { harnessCommitted: false });
    seedWorkspaceShell(dir);
    writeFileSync(seededStateFile(dir), readFileSync(join(FIXTURES_DIR, "state-construction.md"), "utf-8")
      .replace("- **Revision Count**: 0\n", "- **Revision Count**: 0\n- **Unit Build**: refunds\n"));
    const first = sessionStart(dir, "catch-up, the move alone in a Unit's build");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(
      "AI-DLC now keeps repos.json in aidlc/, and this project's is at the root. Want me to move it there on main, as one commit " +
        "of its own? Nothing is pushed. Teammates need AI-DLC 2.12 or newer to find it there. I'd use this commit message:",
    );
    expect(existsSync(join(dir, "repos.json"))).toBe(true);
    expect(git(dir, ["diff", "--cached", "--name-only"])).toBe("");
    expect(first.stdout).toContain("unit commit-record --update --commit-message-file");
    expect(first.stdout).toContain("about the move of repos.json into aidlc/");
  });

  test("in a checkout that builds a Unit, a refused refresh says nothing of AI-DLC's files, and the move is still offered", () => {
    const dir = project(earlierTree);
    seedWorkspaceShell(dir);
    writeFileSync(seededStateFile(dir), readFileSync(join(FIXTURES_DIR, "state-construction.md"), "utf-8")
      .replace("- **Revision Count**: 0\n", "- **Revision Count**: 0\n- **Unit Build**: refunds\n"));
    const agent = join(dir, ".claude", "agents", "aidlc-developer-agent.md");
    writeFileSync(agent, `${readFileSync(agent, "utf-8")}\nmine\n`);
    const first = sessionStart(dir, "catch-up refused, a Unit's build");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    expect(first.stdout).not.toContain("updated its own files");
    expect(first.stdout).toContain("AI-DLC now keeps repos.json in aidlc/, and this project's is at the root. Want me to move it there on main");
  });

  test("with two tools' folders in the project and one refused, the other is refreshed and the line comes", () => {
    const dir = project(earlierTree, { tracked: false });
    const kiro = kiroTreeBehind();
    const added = sh(dir, `aidlc config --project-dir "${dir.replaceAll("\\", "/")}" --harness kiro-ide --quiet --from "${kiro.replaceAll("\\", "/")}"`);
    expect(added.status, added.stdout + added.stderr).toBe(0);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "a second tool"]);
    const kiroStamp = (): string => (JSON.parse(readFileSync(join(dir, ".kiro", "tools", "data", "aidlc-stamp.json"), "utf-8")) as { frameworkVersion: string }).frameworkVersion;
    expect([stampVersion(dir), kiroStamp()]).toEqual([shifted(AIDLC_VERSION, -1), shifted(AIDLC_VERSION, -1)]);
    const theirs = join(dir, ".kiro", "skills", "aidlc", "SKILL.md");
    writeFileSync(theirs, `${readFileSync(theirs, "utf-8")}\nmine\n`);
    const started = sessionStart(dir, "catch-up, one of two refused");
    expect(started.status, started.stdout + started.stderr).toBe(0);
    expect([stampVersion(dir), kiroStamp()]).toEqual([AIDLC_VERSION, shifted(AIDLC_VERSION, -1)]);
    expect(started.stdout).toContain(`AI-DLC updated its own files in this project to ${AIDLC_VERSION}`);
    expect(readFileSync(theirs, "utf-8")).toEndWith("\nmine\n");
  });

  // opencode carries no session-start context: where the offer is worked out its line is not left waiting for the
  // next step, which puts the question itself; where it is not (unattended), today's line waits there.
  test("on opencode, the offer worked out leaves no line waiting; unattended, the line waits for the next step", () => {
    const waiting = (dir: string): string => {
      const file = join(dir, "aidlc", ".aidlc-engine", "sessions", `${SESSION}.person-lines`);
      return existsSync(file) ? readFileSync(file, "utf-8") : "";
    };
    const saved = env;
    try {
      env = { ...env, AIDLC_HARNESS_NAME: "opencode", AIDLC_HARNESS_DIR: ".aidlc" };
      const offered = project(earlierTree, { tracked: false });
      const first = sessionStart(offered, "catch-up, opencode");
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(stampVersion(offered)).toBe(AIDLC_VERSION);
      const file = `aidlc/.aidlc-engine/request-text/unit-record-message-update-${AIDLC_VERSION}.txt`;
      expect(readFileSync(join(offered, ...file.split("/")), "utf-8")).toBe(`Update AI-DLC to ${AIDLC_VERSION}\n`);
      expect(waiting(offered)).not.toContain("AI-DLC updated its own files");
      env = { ...env, AIDLC_UNATTENDED: "1" };
      const quiet = project(earlierTree, { tracked: false });
      const unattended = sessionStart(quiet, "catch-up, opencode unattended");
      expect(unattended.status, unattended.stdout + unattended.stderr).toBe(0);
      expect(waiting(quiet)).toContain("AI-DLC updated its own files");
    } finally {
      env = saved;
    }
  });

  // Kiro runs the chat's start inside the hook of its first message and keeps only the start of what that hook
  // prints, so with work open the question has to sit inside that part, in Kiro CLI and in Kiro IDE alike.
  test("on Kiro, the first message of the first chat after an update, with work open, carries the update's question inside what Kiro keeps", () => {
    for (const [prompt, ide] of [["/aidlc", false], ["continue my AI-DLC workflow", true]] as const) {
      const dir = kiroProjectBehind();
      const first = kiroFirstMessage(dir, prompt, ide);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(first.stdout).toContain("AIDLC WORKFLOW ACTIVE");
      const ask = first.stdout.indexOf("ASK ONCE: first, without telling the person: draft the commit message for AI-DLC's update");
      expect(ask, first.stdout).toBeGreaterThan(-1);
      const asked = first.stdout.slice(ask).split("\n")[0];
      expect(asked).toContain(`AI-DLC updated its own files in this project to ${AIDLC_VERSION}: `);
      expect(asked).toContain("Want me to commit them on main, as one commit of their own? Nothing is pushed.");
      expect(asked).toEndWith("Do not ask again.");
      expect(ask + asked.length, `${ide ? "Kiro IDE" : "Kiro CLI"}: the question ends past what Kiro keeps`).toBeLessThanOrEqual(KIRO_KEEPS);
    }
  });

  test("a project in a folder of its repo: the line counts its own folders", () => {
    const dir = project(earlierTree, { subfolder: true });
    const first = sessionStart(dir, "catch-up, subfolder");
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    expect(first.stdout).toContain(catchUpAsked(dir));
  });

  test("a harness folder git does not track, and a project not in git, say nothing of the files", () => {
    const untracked = project(earlierTree, { tracked: false, harnessCommitted: false });
    const started = sessionStart(untracked, "catch-up, untracked .claude");
    expect(started.status, started.stdout + started.stderr).toBe(0);
    expect(stampVersion(untracked)).toBe(AIDLC_VERSION);
    expect(started.stdout).not.toContain("AI-DLC updated its own files");
    const away = project(earlierTree, { git: false });
    const outside = sessionStart(away, "catch-up, no git");
    expect(outside.status, outside.stdout + outside.stderr).toBe(0);
    expect(stampVersion(away)).toBe(AIDLC_VERSION);
    expect(outside.stdout).not.toContain("AI-DLC updated its own files");
  });

  // A rebase of theirs stopped on a conflict when a chat opens: the refresh waits for a later chat's start, so their
  // own `git add` and `git rebase --continue` go through as without AI-DLC, and nothing of AI-DLC's joins their
  // commit; the next chat's start, with the rebase finished, refreshes as before.
  test("a chat that opens while their rebase is stopped on a conflict changes nothing; the next start after it refreshes", () => {
    const dir = project(earlierTree, { tracked: false });
    const commit = (file: string, text: string, message: string): void => {
      writeFileSync(join(dir, file), text);
      git(dir, ["add", "--", file]);
      git(dir, ["commit", "-q", "-m", message]);
    };
    git(dir, ["switch", "-q", "-c", "feature"]);
    commit("notes.txt", "feature\n", "feature change");
    git(dir, ["switch", "-q", "main"]);
    commit("notes.txt", "main\n", "main change");
    git(dir, ["switch", "-q", "feature"]);
    const stopped = spawnSync("git", ["rebase", "main"], { cwd: dir, encoding: "utf-8", env });
    expect(stopped.status, stopped.stdout + stopped.stderr).not.toBe(0);
    const earlier = stampVersion(dir);
    const started = sessionStart(dir, "catch-up, rebase stopped");
    expect(started.status, started.stdout + started.stderr).toBe(0);
    writeFileSync(join(dir, "notes.txt"), "feature and main\n");
    git(dir, ["add", "--", "notes.txt"]);
    const continued = spawnSync("git", ["rebase", "--continue"], { cwd: dir, encoding: "utf-8", env: { ...env, GIT_EDITOR: "true" } });
    expect(continued.status, continued.stdout + continued.stderr).toBe(0);
    expect(git(dir, ["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean)).toEqual(["notes.txt"]);
    expect(stampVersion(dir)).toBe(earlier);
    expect(started.stdout).not.toContain("AI-DLC updated its own files");
    const next = sessionStart(dir, "catch-up, after the rebase");
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
  });

  test("a pinned project and a newer stamp are left alone", () => {
    const pinned = project(earlierTree, { pin: true });
    expect(sessionStart(pinned, "pinned").status).toBe(0);
    expect(stampVersion(pinned)).toBe(shifted(AIDLC_VERSION, -1));
    expect(existsSync(join(pinned, "repos.json"))).toBe(true);
    const later = project(laterTree);
    expect(sessionStart(later, "newer stamp").status).toBe(0);
    expect(stampVersion(later)).toBe(shifted(AIDLC_VERSION, 1));
    expect(existsSync(join(later, "repos.json"))).toBe(true);
  });

  test("the status line, a tool call's hook, a compaction's start and Cursor's per-prompt probe never run the refresh", () => {
    const dir = project(earlierTree);
    // AI-DLC's status line command, as Claude Code runs it.
    const line = sh(dir, "aidlc engine statusline", JSON.stringify({ session_id: SESSION, cwd: dir }));
    expect(line.status, line.stdout + line.stderr).toBe(0);
    const tool = { session_id: SESSION, cwd: dir, hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(dir, "repos.json") } };
    const pre = sh(dir, hookCommand(dir, "PreToolUse"), JSON.stringify(tool));
    expect(pre.status, pre.stdout + pre.stderr).toBe(0);
    expect(sessionStart(dir, "compaction", { source: "compact" }).status).toBe(0);
    expect(sessionStart(dir, "probe", { source: "resume", rebind_check: true }).status).toBe(0);
    expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    expect(existsSync(join(dir, "repos.json"))).toBe(true);
  });

  test("a refresh config refuses says nothing and stops nothing", () => {
    const dir = project(earlierTree);
    // A file of AI-DLC's the person changed: config refuses to refresh over it.
    const agent = join(dir, ".claude", "agents", "aidlc-developer-agent.md");
    writeFileSync(agent, `${readFileSync(agent, "utf-8")}\nmine\n`);
    const started = sessionStart(dir, "refused refresh");
    expect(started.status, started.stdout + started.stderr).toBe(0);
    expect(started.stdout).not.toContain("repos.json");
    expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    expect(existsSync(join(dir, "repos.json"))).toBe(true);
    expect(readFileSync(agent, "utf-8")).toEndWith("\nmine\n");
    // Refused, it has let go of the lock it takes turns on with a plugin's sync
    // (the folder itself: taking the lock would clear one a dead hook left).
    expect(existsSync(auditLockDir(dir, SYNC_LOCK, SYNC_LOCK))).toBe(false);
  });

  test("while a plugin's sync is at work the refresh waits for it, and refreshes once the sync is through", async () => {
    const dir = project(earlierTree, { tracked: false });
    expect(holdSyncLock(dir)).toBe(true);
    let started: ReturnType<typeof startBeside>;
    try {
      started = startBeside(dir, hookCommand(dir, "SessionStart"));
      await chatNoteWritten(dir);
      // On Linux well past the time a refresh with nothing beside it takes. On a
      // slower machine the next case, with the hook's wait cut short, shows it.
      await Promise.race([started, Bun.sleep(5_000)]);
      expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    } finally {
      letSyncLockGo(dir);
    }
    const ended = await started;
    expect(ended.status, ended.stdout + ended.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    expect(ended.stdout).toContain("AI-DLC updated its own files");
  });

  test("a sync that is not through in time leaves the refresh to the next start, with nothing said", async () => {
    const dir = project(earlierTree, { tracked: false });
    const before = git(dir, ["status", "--porcelain", "-uall"]);
    expect(holdSyncLock(dir)).toBe(true);
    try {
      const started = await startBeside(dir, hookCommand(dir, "SessionStart"), { AIDLC_AUDIT_LOCK_TIMEOUT_MS: "1000" });
      expect(started.status, started.stdout + started.stderr).toBe(0);
      expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
      expect(git(dir, ["status", "--porcelain", "-uall"])).toBe(before);
      expect(started.stdout).not.toContain("updated its own files");
      expect(started.stderr).toBe("");
    } finally {
      letSyncLockGo(dir);
    }
    const next = sessionStart(dir, "catch-up, after the sync that hung");
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    expect(next.stdout).toContain("AI-DLC updated its own files");
  });

  test("a refused refresh never says AI-DLC updated its files, whatever else wrote under them meanwhile", async () => {
    const dir = project(earlierTree, { tracked: false });
    const agent = join(dir, ".claude", "agents", "aidlc-developer-agent.md");
    writeFileSync(agent, `${readFileSync(agent, "utf-8")}\nmine\n`);
    const other = join(dir, ".claude", "skills", "aidlc", "SKILL.md");
    let through = false;
    const started = startBeside(dir, hookCommand(dir, "SessionStart")).finally(() => { through = true; });
    for (let n = 0; !through; n++) {
      appendFileSync(other, `<!-- ${n} -->\n`);
      await Bun.sleep(20);
    }
    const ended = await started;
    expect(ended.status, ended.stdout + ended.stderr).toBe(0);
    expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    expect(ended.stdout).not.toContain("updated its own files");
  });

  // Runs `during` while the start hook waits for a sync's lock, then lets the lock go.
  async function whileTheHookWaits(dir: string, during: () => void): Promise<{ status: number; stdout: string; stderr: string }> {
    expect(holdSyncLock(dir)).toBe(true);
    let started: ReturnType<typeof startBeside>;
    try {
      started = startBeside(dir, hookCommand(dir, "SessionStart"));
      await chatNoteWritten(dir);
      // Past what the hook reads before it asks for the lock.
      await Bun.sleep(3_000);
      during();
    } finally {
      letSyncLockGo(dir);
    }
    const ended = await started;
    expect(ended.status, ended.stdout + ended.stderr).toBe(0);
    return ended;
  }

  test("a settings file the person changes while the refresh waits is left by the update's commit, and named", async () => {
    const dir = project(earlierTree, { tracked: false });
    const settings = join(dir, ".claude", "settings.json");
    const ended = await whileTheHookWaits(dir, () => {
      writeFileSync(settings, `${JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf-8")), language: "japanese" }, null, 2)}\n`);
    });
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    expect(JSON.parse(readFileSync(settings, "utf-8")).language).toBe("japanese");
    expect(ended.stdout).toContain("I'd leave .claude/settings.json out");
  });

  test("a merge the person begins while the refresh waits keeps it for a later start", async () => {
    const dir = project(earlierTree, { tracked: false });
    const ended = await whileTheHookWaits(dir, () => {
      writeFileSync(join(dir, ".git", "MERGE_HEAD"), `${git(dir, ["rev-parse", "HEAD"])}\n`);
    });
    expect(stampVersion(dir)).toBe(shifted(AIDLC_VERSION, -1));
    expect(ended.stdout).not.toContain("updated its own files");
  });

  // The plugin as Claude Code lists it, not in the project yet, and the sync its hook runs.
  function installedPlugin(): NodeJS.ProcessEnv {
    const claude = realpathSync(mkdtempSync(join(root, "claude-home-")));
    const plugin = join(claude, "plugins", "cache", "aidlc-plugins", "aidlc-test-pro", "installed");
    cpSync(join(REPO_ROOT, "dist", "plugins", "test-pro", "claude"), plugin, { recursive: true });
    const { version } = JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf-8")) as { version: string };
    writeFileSync(join(claude, "plugins", "installed_plugins.json"), JSON.stringify({
      version: 2, plugins: { "aidlc-test-pro@aidlc-plugins": [{ scope: "user", installPath: plugin, version }] },
    }));
    writeFileSync(join(claude, "settings.json"), JSON.stringify({ enabledPlugins: { "aidlc-test-pro@aidlc-plugins": true } }));
    return { CLAUDE_CONFIG_DIR: claude, CLAUDE_PLUGIN_ROOT: plugin, AIDLC_HARNESS_DIR: ".claude", AIDLC_HARNESS_NAME: "claude" };
  }

  // Refreshed, with every file of the plugin there as its record says, and nothing left for a sync to do.
  async function expectBothIn(dir: string, plugin: NodeJS.ProcessEnv): Promise<void> {
    expect(stampVersion(dir)).toBe(AIDLC_VERSION);
    const { files } = JSON.parse(readFileSync(join(dir, ".claude", "tools", "data", "plugin-owned-test-pro.json"), "utf-8")) as {
      files: Array<{ path: string; sha256: string }>;
    };
    expect(files.length).toBeGreaterThan(0);
    const now = (path: string): string => existsSync(join(dir, path))
      ? `sha256:${createHash("sha256").update(readFileSync(join(dir, path))).digest("hex")}`
      : "gone";
    expect(files.filter((file) => now(file.path) !== file.sha256)).toEqual([]);
    const graph = join(dir, ".claude", "tools", "data", "stage-graph.json");
    const before = [now(".claude/agents/aidlc-quality-agent.md"), readFileSync(graph, "utf-8")];
    expect(before[1]).toContain("test-pro");
    const again = await startBeside(dir, "aidlc engine plugin sync", plugin);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect([now(".claude/agents/aidlc-quality-agent.md"), readFileSync(graph, "utf-8")]).toEqual(before);
  }

  for (const [order, name] of [
    ["together", "started together"],
    ["sync", "the plugin's sync first"],
    ["start", "the refresh first"],
  ] as const) {
    test(`the first start after an update brings in both the refresh and what a plugin has new: ${name}`, async () => {
      const dir = project(earlierTree, { tracked: false });
      const plugin = installedPlugin();
      const start = () => startBeside(dir, hookCommand(dir, "SessionStart"), { CLAUDE_CONFIG_DIR: plugin.CLAUDE_CONFIG_DIR });
      const sync = () => startBeside(dir, "aidlc engine plugin sync", plugin);
      const ended = order === "together" ? await Promise.all([start(), sync()])
        : order === "sync" ? [await sync(), await start()]
        : [await start(), await sync()];
      for (const one of ended) expect(one.status, one.stdout + one.stderr).toBe(0);
      await expectBothIn(dir, plugin);
    });
  }

  // The person's own git with one line changed on both sides, so a rebase, merge, cherry-pick or revert of
  // it stops at a conflict in notes.txt.
  const STOPPED = {
    rebase: ["rebase", "main"],
    merge: ["merge", "main"],
    "cherry-pick": ["cherry-pick", "main"],
    revert: ["revert", "--no-edit", "one"],
  } as const;
  function partedNotes(dir: string): void {
    const commit = (text: string): void => {
      writeFileSync(join(dir, "notes.txt"), `${text}\n`);
      git(dir, ["add", "notes.txt"]);
      git(dir, ["commit", "-q", "-m", text]);
    };
    commit("zero");
    commit("one");
    git(dir, ["tag", "one"]);
    git(dir, ["checkout", "-q", "-b", "feature"]);
    commit("two");
    git(dir, ["checkout", "-q", "main"]);
    commit("three");
    git(dir, ["checkout", "-q", "feature"]);
  }
  function stopAtConflict(dir: string, operation: keyof typeof STOPPED): void {
    const begun = spawnSync("git", [...STOPPED[operation]], { cwd: dir, encoding: "utf-8", env });
    expect(begun.status, begun.stdout + begun.stderr).toBe(1);
    expect(git(dir, ["status", "--porcelain", "--", "notes.txt"])).toMatch(/^(?:UU|AA) notes\.txt$/);
  }
  const shown = (dir: string): string => git(dir, ["status", "--porcelain", "-uall"]);
  const pluginHook = (plugin: NodeJS.ProcessEnv): string =>
    (JSON.parse(readFileSync(join(plugin.CLAUDE_PLUGIN_ROOT ?? "", "hooks", "hooks.json"), "utf-8")) as {
      hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
    }).hooks.SessionStart[0].hooks[0].command;
  // A chat's start as Claude Code makes it: AI-DLC's start hook and the plugin's own, together.
  async function chatStarts(dir: string, plugin: NodeJS.ProcessEnv): Promise<{ start: string; sync: string }> {
    const { CLAUDE_CONFIG_DIR, CLAUDE_PLUGIN_ROOT } = plugin;
    const [start, sync] = await Promise.all([
      startBeside(dir, hookCommand(dir, "SessionStart"), { CLAUDE_CONFIG_DIR }),
      startBeside(dir, pluginHook(plugin), { CLAUDE_CONFIG_DIR, CLAUDE_PLUGIN_ROOT }),
    ]);
    for (const one of [start, sync]) expect(one.status, one.stdout + one.stderr).toBe(0);
    return { start: start.stdout, sync: sync.stdout + sync.stderr };
  }
  // The sync as the agent runs it for a person who typed it: the chat's shell has no plugin folder in it.
  function typedSync(dir: string, options = "", extra: NodeJS.ProcessEnv = {}): string {
    const r = spawnSync(shell, ["-c", `aidlc engine plugin sync${options}`], {
      cwd: dir, encoding: "utf-8", env: { ...env, ...extra }, input: "", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    return r.stdout;
  }
  const syncUndone = (dir: string, folder = ".claude"): void => {
    git(dir, ["checkout", "-q", "--", folder, "aidlc"]);
    git(dir, ["clean", "-fdq", "--", folder, "aidlc"]);
  };
  const SYNCED = "plugin sync complete: 1 plugin(s)";

  for (const due of ["the plugin", "the update and the plugin"] as const) {
    test(`a rebase stopped at a conflict goes on after a chat's start with ${due} due, and the next start brings in all of it`, async () => {
      const dir = project(due === "the plugin" ? stampedTree(AIDLC_VERSION) : earlierTree, { tracked: false });
      partedNotes(dir);
      stopAtConflict(dir, "rebase");
      const plugin = installedPlugin();
      const before = shown(dir);
      const waited = await chatStarts(dir, plugin);
      expect(shown(dir)).toBe(before);
      expect(waited.sync).toBe("");
      expect(waited.start).not.toContain("updated its own files");
      writeFileSync(join(dir, "notes.txt"), "both\n");
      git(dir, ["add", "notes.txt"]);
      const wentOn = spawnSync("git", ["rebase", "--continue"], { cwd: dir, encoding: "utf-8", env: { ...env, GIT_EDITOR: "true" } });
      expect(wentOn.status, wentOn.stdout + wentOn.stderr).toBe(0);
      expect(git(dir, ["show", "--name-only", "--format=", "HEAD"])).toBe("notes.txt");
      expect((await chatStarts(dir, plugin)).sync).toContain(SYNCED);
      await expectBothIn(dir, plugin);
    });
  }

  test("a stopped merge, cherry-pick or revert keeps a plugin's news for a later start too", async () => {
    const dir = project(stampedTree(AIDLC_VERSION), { tracked: false });
    partedNotes(dir);
    const plugin = installedPlugin();
    for (const operation of ["merge", "cherry-pick", "revert"] as const) {
      stopAtConflict(dir, operation);
      const before = shown(dir);
      expect((await chatStarts(dir, plugin)).sync, operation).toBe("");
      expect(shown(dir), operation).toBe(before);
      git(dir, [operation, "--abort"]);
    }
  });

  test("a sync they type in the middle of a rebase runs and says what it always says, with any option too", async () => {
    const dir = project(stampedTree(AIDLC_VERSION), { tracked: false });
    partedNotes(dir);
    stopAtConflict(dir, "rebase");
    const plugin = installedPlugin();
    const { CLAUDE_CONFIG_DIR, CLAUDE_PLUGIN_ROOT } = plugin;
    expect(typedSync(dir, "", { CLAUDE_CONFIG_DIR })).toStartWith(`${SYNCED}\ntest-pro's rules are in team.md`);
    await expectBothIn(dir, { CLAUDE_CONFIG_DIR });
    // A start with nothing new has nothing to keep for later, and prints its line as ever.
    expect((await chatStarts(dir, plugin)).sync).toBe(`${SYNCED}\n`);
    // No hook passes an option of theirs, so one is typed whatever the shell holds.
    syncUndone(dir);
    const answered = JSON.parse(typedSync(dir, " --json", { CLAUDE_CONFIG_DIR, CLAUDE_PLUGIN_ROOT })) as { ok: boolean; data: { synced: string[] } };
    expect([answered.ok, answered.data.synced]).toEqual([true, ["test-pro"]]);
    await expectBothIn(dir, { CLAUDE_CONFIG_DIR });
  });

  test("a plugin AI-DLC cannot use is said once, by the start after the rebase", async () => {
    const dir = project(stampedTree(AIDLC_VERSION), { tracked: false });
    partedNotes(dir);
    stopAtConflict(dir, "rebase");
    const plugin = installedPlugin();
    const manifest = join(plugin.CLAUDE_PLUGIN_ROOT ?? "", ".aidlc-plugin", "plugin.json");
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf-8")), dependencies: ["core@>=99.0.0"] }));
    const before = shown(dir);
    expect((await chatStarts(dir, plugin)).sync).toBe("");
    expect(shown(dir)).toBe(before);
    git(dir, ["rebase", "--abort"]);
    const said = [(await chatStarts(dir, plugin)).sync, (await chatStarts(dir, plugin)).sync];
    expect(said.map((text) => text.includes("99.0.0"))).toEqual([true, false]);
  });

  // Kiro hands its hook no plugin folder, and the hook's command reads as one typed: the event on stdin tells them apart.
  test("on Kiro, the plugin's own hook waits for a later start, and the same command typed runs", async () => {
    const tree = join(REPO_ROOT, "dist-release", "kiro-ide");
    const dir = realpathSync(mkdtempSync(join(root, "kiro-stopped-")));
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.name", "lee"]);
    git(dir, ["config", "user.email", "lee@example.test"]);
    const configured = sh(dir, `aidlc config --project-dir "${dir.replaceAll("\\", "/")}" --harness kiro-ide --quiet --from "${tree.replaceAll("\\", "/")}"`);
    expect(configured.status, configured.stdout + configured.stderr).toBe(0);
    cpSync(join(REPO_ROOT, "dist", "plugins", "test-pro", "kiro-ide", ".kiro"), join(dir, ".kiro"), { recursive: true });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "setup"]);
    partedNotes(dir);
    stopAtConflict(dir, "rebase");
    const registered = JSON.parse(readFileSync(join(dir, ".kiro", "hooks", "aidlc-test-pro-compose.json"), "utf-8")) as {
      hooks: Array<{ action: { command: string } }>;
    };
    const before = shown(dir);
    const hook = await startBeside(dir, registered.hooks[0].action.command);
    expect([hook.status, hook.stdout, hook.stderr]).toEqual([0, "", ""]);
    expect(shown(dir)).toBe(before);
    const options = " --harness-dir .kiro --plugin-root ./.kiro/aidlc-plugins/aidlc-test-pro";
    // Typed with nothing on stdin, and with stdin closed.
    for (const stdin of ["", " <&-"]) {
      expect(typedSync(dir, `${options}${stdin}`)).toStartWith(SYNCED);
      expect(shown(dir)).not.toBe(before);
      syncUndone(dir, ".kiro");
      expect(shown(dir)).toBe(before);
    }
    // From a shell that leaves stdin open and sends nothing, it runs as well, and the command ends.
    const open = Bun.spawn([shell, "-c", `aidlc engine plugin sync${options}`], {
      cwd: dir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    const [status, stdout, stderr] = await Promise.all([open.exited, new Response(open.stdout).text(), new Response(open.stderr).text()]);
    open.stdin.end();
    expect(status, stdout + stderr).toBe(0);
    expect(stdout).toStartWith(SYNCED);
    expect(shown(dir)).not.toBe(before);
  });

});
