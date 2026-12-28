// covers: cli:aidlc-utility(intent add-repo, intent remove-repo, intent set-repos), function:handleIntentRepos, function:plannedRepoClone, function:unitsRepoChangeAtChange, function:stageWorkspaceRepo, function:installWorkspaceRepo, function:workspaceManifestWith, function:hostedAddressOwner, function:withoutCredentials
//
// A piece of work that already records sibling repos gains or loses one, at any
// stage. The engine checks the name and the folder (a real .git entry, which a
// commit can never carry), clones a repo that is not here yet the way
// workspace-sync does and with the person's own git setup, writes repos.json,
// records INTENT_REPOS_CHANGED, then the registry row, and says one line. After
// Units Generation is approved the change lands too: relaxed or off record it
// as accepted with one line; strict leaves the question to the next step.
// Work that records none works on the workspace folder itself: before
// Construction it takes its first repos, from where repos.json puts them or the
// folder the person named; after, add-checkout is the way on.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import {
  AIDLC_SRC,
  REPO_ROOT,
  cleanupTestProject,
  createTestProject,
  intentsDirOf,
  resetAidlcEnv,
  seededRecordDir,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import {
  readUnitSourceManifest,
  repoDir,
  stateDigest,
  writeActiveDirectiveMarker,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { reposCommitOffer } from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { extMarkerAddress } from "../harness/git-ext-marker.ts";
import { gitBashPath, gitBashSkipReason } from "../harness/git-bash.ts";

const UTIL = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const GUARD = join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts");
const SESSION = "01995000-7a11-7000-8000-00000000ad01";
let proj: string;

function guardBash(command: string): { code: number; stderr: string } {
  const r = spawnSync(process.execPath, [GUARD], {
    cwd: proj,
    input: JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: SESSION,
      cwd: proj,
      tool_name: "Bash",
      tool_input: { command },
    }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj },
    encoding: "utf-8",
  });
  return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

function personSays(prompt: string): void {
  const r = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: proj,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" },
    encoding: "utf-8",
  });
  if (r.status !== 0) throw new Error(`record-human-turn failed: ${r.stderr}`);
}

// The person's own git setup for these runs: one global config file of theirs,
// whose insteadOf rules send the team's addresses to local bare repos.
let gitHome: string;
let gitConfig: string;
function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

// A refusal prints {"error": "..."}: its text is read the way it is said, so a
// Windows path in it has single backslashes.
// A run from a host's own shell names no chat unless a case gives one.
const CHAT_VARIABLES = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "CODEX_THREAD_ID", "KIRO_SESSION_ID", "AIDLC_SESSION_OVERRIDE"];

function utility(args: string[], env: NodeJS.ProcessEnv = {}): { rc: number; out: string } {
  const base = gitEnv();
  for (const name of CHAT_VARIABLES) delete base[name];
  const r = spawnSync(process.execPath, [UTIL, ...args, "--project-dir", proj], {
    cwd: proj,
    encoding: "utf-8",
    env: { ...base, ...env },
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").map((line) => {
    try {
      const value = JSON.parse(line) as { error?: unknown };
      return typeof value?.error === "string" ? value.error : line;
    } catch {
      return line;
    }
  }).join("\n");
  return { rc: r.status ?? -1, out };
}

function git(dir: string, args: string[]): void {
  const r = spawnSync(
    "git",
    ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf-8" },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

// A bare repo under the person's git home, with one commit, that an address
// in their git config points at.
function bareRepo(owner: string, name: string): string {
  const work = join(gitHome, "work", owner, name);
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "api.ts"), "export const api = 1;\n");
  git(work, ["init", "-q", "-b", "main"]);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-qm", "seed"]);
  const bare = join(gitHome, "remotes", owner, `${name}.git`);
  mkdirSync(join(gitHome, "remotes", owner), { recursive: true });
  const r = spawnSync("git", ["clone", "-q", "--bare", work, bare], { encoding: "utf-8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git clone --bare failed: ${r.stderr}`);
  return bare;
}

// A backslash inside a quoted git config value is an escape, so the base is
// written with forward slashes, which git takes on Windows too.
function insteadOf(prefix: string, owner: string): void {
  const base = join(gitHome, "remotes", owner).replaceAll("\\", "/");
  writeFileSync(gitConfig, `${readFileSync(gitConfig, "utf-8")}[url "${base}/"]\n\tinsteadOf = ${prefix}\n`);
}

// Every git process the add starts writes a line here; a file never made means none ran.
function gitTrace(): { env: NodeJS.ProcessEnv; ranRemote: () => boolean } {
  const file = join(mkdtempSync(join(gitHome, "trace-")), "trace.log");
  return {
    env: { GIT_TRACE: file },
    ranRemote: () => existsSync(file) && /\bgit (clone|fetch|ls-remote)\b/.test(readFileSync(file, "utf-8")),
  };
}

function notListedLine(name: string): string {
  return `${name} is not in this workspace yet, and no repos.json lists it, so there is no address to clone it from. ` +
    "Give its clone address with --url, or clone it beside the other repos, then add it again; " +
    "if it is already cloned somewhere else, give its folder with --path.";
}

function stagingLeft(): string[] {
  return readdirSync(proj).filter((name) => name.startsWith(".aidlc-workspace-sync-txn-"));
}

function unitsApproved(policy: "strict" | "relaxed" | "off"): void {
  setCheckbox("units-generation", "x");
  const statePath = seededStateFile(proj);
  writeFileSync(
    statePath,
    readFileSync(statePath, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, `- **Change Control**: ${policy} (you)`),
  );
  appendAuditEntry("STAGE_COMPLETED", { Stage: "units-generation", Details: "approved", Artifacts: "units" }, proj);
}

// A sibling code repo: an immediate child of the workspace with its own .git.
function siblingRepo(name: string): void {
  const dir = join(proj, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "index.ts"), "export const x = 1;\n");
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "seed"]);
}

function registry(): string {
  return join(intentsDirOf(proj), "intents.json");
}

function recordRepos(repos: string[]): void {
  const rows = JSON.parse(readFileSync(registry(), "utf-8")) as Array<Record<string, unknown>>;
  writeFileSync(registry(), `${JSON.stringify(rows.map((row) => ({ ...row, repos })), null, 2)}\n`);
}

function repos(): string[] | undefined {
  return (JSON.parse(readFileSync(registry(), "utf-8")) as Array<{ repos?: string[] }>)[0].repos;
}

function audit(): string {
  const dir = join(seededRecordDir(proj), "audit");
  if (!existsSync(dir)) return "";
  return readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf-8")).join("\n");
}

function setCheckbox(slug: string, mark: string): void {
  const statePath = seededStateFile(proj);
  const state = readFileSync(statePath, "utf-8");
  writeFileSync(statePath, state.replace(new RegExp(`^- \\[.\\] ${slug} `, "m"), `- [${mark}] ${slug} `));
}

describe("intent add-repo / remove-repo", () => {
  beforeEach(() => {
    resetAidlcEnv();
    gitHome = mkdtempSync(join(tmpdir(), "aidlc-add-repo-git-"));
    gitConfig = join(gitHome, "gitconfig");
    writeFileSync(gitConfig, "[user]\n\temail = t@t\n\tname = t\n[init]\n\tdefaultBranch = main\n");
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md"); // Current Stage: feasibility; Units Generation pending
    siblingRepo("app-a");
    siblingRepo("app-b");
    recordRepos(["app-a"]);
  });

  afterEach(() => {
    cleanupTestProject(proj);
    cleanupTestProject(gitHome);
  });

  test("adds a sibling repo: the registry row, the audit row, one line", () => {
    const r = utility(["intent", "add-repo", "app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a", "app-b"]);
    expect(r.out).toContain("Added app-b to this piece of work's repos.");
    expect(r.out).toContain("You can remove it again any time.");
    const rows = audit();
    expect(rows).toContain("**Event**: INTENT_REPOS_CHANGED");
    expect(rows).toContain("**Added**: app-b");
    expect(rows).toContain("**Repos**: app-a, app-b");
  });

  test("the Construction manifest that named the repo is accepted once the repo is recorded", () => {
    const dir = join(seededRecordDir(proj), "construction", "alpha", "code-generation");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "source-manifest.json"),
      `${JSON.stringify({ stage: "code-generation", unit: "alpha", version: 1, writes: [{ repo: "app-b", path: "src/" }] })}\n`,
    );
    const before = readUnitSourceManifest(proj, "code-generation", "alpha");
    expect(before.ok).toBe(false);
    if (!before.ok) {
      expect(before.reason).toContain('"app-b" is not recorded for this intent');
      expect(before.unrecordedRepo).toBe("app-b");
    }
    expect(utility(["intent", "add-repo", "app-b"]).rc).toBe(0);
    expect(readUnitSourceManifest(proj, "code-generation", "alpha").ok).toBe(true);
  });

  test("a reason that carries an address with a credential is recorded without it", () => {
    const r = utility(["intent", "add-repo", "app-b", "--reason", "the API moved to https://bot:s3cret-tok@git.example.invalid/acme/app-b.git"]);
    expect(r.rc, r.out).toBe(0);
    expect(audit()).not.toContain("s3cret-tok");
    expect(audit()).toContain("**Reason**: the API moved to https://***@git.example.invalid/acme/app-b.git");
  });

  test("a repo already recorded changes nothing and says so", () => {
    const r = utility(["intent", "add-repo", "app-a"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a"]);
    expect(r.out).toContain("app-a is already one of this piece of work's repos; nothing changed.");
    expect(audit()).not.toContain("INTENT_REPOS_CHANGED");
  });

  // A folder given for a repo the work already records: nothing changes, and
  // the answer gives the agent the exact entry that keeps it there on this
  // computer (the person's own aidlc/repos.local.json, which AI-DLC never
  // writes), the path with forward slashes as a Windows path is typed.
  const KEEP = (path: string): string => `app-a is already one of this piece of work's repos; nothing changed. To keep it at ${path} ` +
    `on this computer, add {"name": "app-a", "path": "${path}"} to the "repos" list in aidlc/repos.local.json.`;
  test("a repo already recorded, given a folder where a checkout of it is: nothing changed, and the entry that keeps it there", () => {
    mkdirSync(join(proj, "vendor"), { recursive: true });
    git(join(proj, "vendor"), ["init", "-q", "app-a"]);
    for (const path of ["vendor/app-a", "vendor\\app-a"]) {
      const r = utility(["intent", "add-repo", "app-a", "--path", path]);
      expect(r.rc, r.out).toBe(0);
      expect(r.out).toContain(KEEP("vendor/app-a"));
      expect(r.out).not.toContain("Then add it again");
    }
    expect(repos()).toEqual(["app-a"]);
    expect(existsSync(join(proj, "aidlc", "repos.local.json"))).toBe(false);
    expect(audit()).not.toContain("INTENT_REPOS_CHANGED");
  });

  test("a repo already recorded, given a folder with no checkout yet: the entry, then the add again that clones it there", () => {
    const r = utility(["intent", "add-repo", "app-a", "--path", "vendor/app-a"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain(`${KEEP("vendor/app-a")} Then add it again with no --path, and it is cloned there.`);
    expect(existsSync(join(proj, "vendor"))).toBe(false);
  });

  test("a repo already recorded, given the folder it is already at: nothing changed, and nothing more", () => {
    const r = utility(["intent", "add-repo", "app-a", "--path", "app-a"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("app-a is already one of this piece of work's repos; nothing changed.");
    expect(r.out).not.toContain("repos.local.json");
  });

  // On Windows a folder's name is the same folder in any letter case.
  test.if(process.platform === "win32")("on Windows, the folder it is already at typed in another letter case: nothing more", () => {
    const r = utility(["intent", "add-repo", "app-a", "--path", "APP-A"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("app-a is already one of this piece of work's repos; nothing changed.");
    expect(r.out).not.toContain("repos.local.json");
  });

  test("refuses a name that is not a repo name", () => {
    const r = utility(["intent", "add-repo", "../outside"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("is not a repo name");
    expect(repos()).toEqual(["app-a"]);
  });

  test("refuses a folder without a real .git entry, including a committed folder shaped like a repo", () => {
    const shaped = join(proj, "vendor");
    mkdirSync(join(shaped, "objects"), { recursive: true });
    mkdirSync(join(shaped, "refs"), { recursive: true });
    writeFileSync(join(shaped, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(shaped, "config"), "[core]\n\tbare = false\n\tworktree = .\n");
    const r = utility(["intent", "add-repo", "vendor"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("is not a Git checkout");
    expect(repos()).toEqual(["app-a"]);
  });

  // A workspace that is no checkout of its own is not listed beside its first
  // repo, so the work then reads that repo and the workspace's top-level files.
  test("work that records no repos takes its first one before Construction, said once", () => {
    recordRepos([]);
    const r = utility(["intent", "add-repo", "app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-b"]);
    expect(r.out).toContain("Added app-b to this piece of work's repos. ");
    expect(r.out).not.toContain("until now it worked on the workspace folder itself");
    expect(audit()).toContain("**Added**: app-b");
  });

  test("removes a repo, never the last one", () => {
    recordRepos(["app-a", "app-b"]);
    const r = utility(["intent", "remove-repo", "app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a"]);
    expect(r.out).toContain("Removed app-b from this piece of work's repos. Its folder stays. You can add it back any time.");
    expect(audit()).toContain("**Removed**: app-b");
    const last = utility(["intent", "remove-repo", "app-a"]);
    expect(last.rc).not.toBe(0);
    expect(last.out).toContain("is the only repo this piece of work records");
    expect(repos()).toEqual(["app-a"]);
    const absent = utility(["intent", "remove-repo", "app-b"]);
    expect(absent.rc, absent.out).toBe(0);
    expect(absent.out).toContain("app-b is not one of this piece of work's repos");
  });

  test("after Units Generation is approved under strict the add lands, and the question is left to the next step", () => {
    unitsApproved("strict");
    const r = utility(["intent", "add-repo", "app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a", "app-b"]);
    expect(r.out).not.toContain("go back to Units Generation");
    expect(r.out).not.toContain("carrying on with its Units");
    expect(audit()).toContain("**Added**: app-b");
    expect(audit()).not.toContain("CHANGE_ACCEPTED");
  });

  for (const policy of ["relaxed", "off"] as const) {
    test(`after Units Generation is approved under ${policy} the change is recorded as accepted, once, with the way back`, () => {
      unitsApproved(policy);
      const r = utility(["intent", "add-repo", "app-b"]);
      expect(r.rc, r.out).toBe(0);
      expect(repos()).toEqual(["app-a", "app-b"]);
      expect(r.out).toContain(
        "Units Generation was approved before this change: carrying on with its Units and app-b added. You can go back to Units Generation any time.",
      );
      const accepted = audit().split("\n## ").filter((block) => block.includes("CHANGE_ACCEPTED"));
      expect(accepted).toHaveLength(1);
      expect(accepted[0]).toContain("**Checkpoint**: units-generation");
      expect(accepted[0]).toMatch(/\*\*Recorded\*\*: app-a \(Units Generation approved \d{4}-\d\d-\d\dT[\d:]+Z\)/);
      expect(accepted[0]).toContain("**Current**: app-a, app-b");
    });
  }

  test("removing the repo added after Units Generation is the undo: nothing more to decide", () => {
    unitsApproved("off");
    expect(utility(["intent", "add-repo", "app-b"]).rc).toBe(0);
    const before = audit().split("CHANGE_ACCEPTED").length;
    const r = utility(["intent", "remove-repo", "app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a"]);
    expect(r.out).not.toContain("carrying on with its Units");
    expect(audit().split("CHANGE_ACCEPTED").length).toBe(before);
  });

  test("set-repos after Units Generation lands too, and names add-repo for a repo not cloned here", () => {
    unitsApproved("off");
    const r = utility(["intent", "set-repos", "app-a,app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a", "app-b"]);
    expect(r.out).toContain("This work now covers app-a and app-b. Units Generation was approved before this change:");
    const missing = utility(["intent", "set-repos", "app-a,payments"]);
    expect(missing.rc).not.toBe(0);
    expect(missing.out).toContain("Nothing was changed. To clone it and add it to this work, run `");
    expect(missing.out).toContain("intent add-repo payments`.");
    expect(repos()).toEqual(["app-a", "app-b"]);
  });

  // In Code Generation, before a plan is approved, the plan-approval guard holds
  // the build: the developer and the code. A repo change is AI-DLC's own
  // command, and the engine owns its judgement (whose folder, which flags), so
  // the guard passes it in its plain native spelling whether or not a person
  // has spoken yet.
  test("the plan-approval guard lets the person's repo change through while a plan waits", () => {
    const statePath = seededStateFile(proj);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace("- **Current Stage**: feasibility", "- **Current Stage**: code-generation"),
    );
    // The engine has named the step (Code Generation runs, its plan not yet
    // approved), so the guard watches the agent's commands.
    writeActiveDirectiveMarker(proj, {
      kind: "run-stage",
      stage: "code-generation",
      state_sha256: stateDigest(readFileSync(statePath, "utf-8")),
    });
    const unasked = guardBash("aidlc engine intent add-repo app-b");
    expect(unasked.code, unasked.stderr).toBe(0);
    personSays("the consent banner also needs a change in app-b, add that repo to this piece of work");
    const addition = guardBash("aidlc engine intent add-repo app-b");
    expect(addition.code, addition.stderr).toBe(0);
    const removal = guardBash("aidlc engine intent remove-repo app-b");
    expect(removal.code, removal.stderr).toBe(0);
    const flagged = guardBash('aidlc engine intent add-repo app-b --reason "the banner needs it"');
    expect(flagged.code, flagged.stderr).toBe(0);
    // Another folder on the line is the engine's own to refuse.
    expect(guardBash("aidlc engine intent add-repo app-b --project-dir /elsewhere").code).toBe(0);
  });

  test("the line says what Reverse Engineering will do for the new repo", () => {
    const pending = utility(["intent", "add-repo", "app-b"]);
    expect(pending.out).toContain("Reverse Engineering will cover app-b when it runs.");
    recordRepos(["app-a"]);
    setCheckbox("reverse-engineering", "x");
    const done = utility(["intent", "add-repo", "app-b"]);
    expect(done.out).toContain(
      "Reverse Engineering has not documented app-b yet, so it and the stages that read the code knowledge may show as behind until you revisit them.",
    );
  });

  test("the line on removing a repo repos.json lists says its line stays and how to drop it", () => {
    recordRepos(["app-a", "app-b"]);
    writeFileSync(join(proj, "repos.json"), '{ "org": "acme", "repos": [{ "name": "app-a" }, { "name": "app-b" }] }\n');
    const r = utility(["intent", "remove-repo", "app-b"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain(
      "Removed app-b from this piece of work's repos. Its folder stays, and so does its line in repos.json (delete that line to take it off the workspace's list). You can add it back any time.",
    );
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toContain('"app-b"');
  });
});

describe("intent add-repo clones a repo that is not here yet", () => {
  beforeEach(() => {
    resetAidlcEnv();
    gitHome = mkdtempSync(join(tmpdir(), "aidlc-add-repo-git-"));
    gitConfig = join(gitHome, "gitconfig");
    writeFileSync(gitConfig, "[user]\n\temail = t@t\n\tname = t\n[init]\n\tdefaultBranch = main\n");
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    siblingRepo("app-a");
    recordRepos(["app-a"]);
  });

  afterEach(() => {
    cleanupTestProject(proj);
    cleanupTestProject(gitHome);
  });

  test("a repo repos.json lists with its address is cloned from it, through the person's own git config: installed, recorded, said", () => {
    bareRepo("acme", "payments");
    insteadOf("git@github.com:acme/", "acme");
    const raw = '{\n  // the team\'s repos\n  "org": "acme",\n  "repos": [\n    { "name": "app-a" },\n    { "name": "payments", "url": "git@github.com:acme/payments.git" }\n  ]\n}\n';
    writeFileSync(join(proj, "repos.json"), raw);
    const r = utility(["intent", "add-repo", "payments", "--reason", "the consent API lives in payments"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out.trim()).toBe(
      "Cloned payments from git@github.com:acme/payments.git and added it to this piece of work's repos. " +
        "Reverse Engineering will cover payments when it runs. You can remove it again any time.",
    );
    expect(existsSync(join(proj, "payments", "src", "api.ts"))).toBe(true);
    expect(repos()).toEqual(["app-a", "payments"]);
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toContain("/payments/\n");
    expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toContain("/.aidlc-workspace-sync-txn-*/\n");
    expect(JSON.parse(readFileSync(join(proj, "aidlc.code-workspace"), "utf-8")).folders).toContainEqual({ path: "payments" });
    const rows = audit();
    expect(rows).toContain("**Added**: payments");
    expect(rows).toContain("**Cloned From**: git@github.com:acme/payments.git");
    expect(rows).toContain("**Reason**: the consent API lives in payments");
    expect(rows).toMatch(/\*\*Source Baseline Addition\*\*: sha256:[0-9a-f]{64}/);
    expect(stagingLeft()).toEqual([]);
  });

  // What the answer to a folder given for a recorded repo says, followed: the
  // entry written by hand in their own list, then the add again with no
  // --path, which clones it at that folder.
  test("a recorded repo not here, given a folder: the entry the answer names, written by hand, then the add again clones it there", () => {
    bareRepo("acme", "payments");
    insteadOf("git@github.com:acme/", "acme");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }, { name: "payments", url: "git@github.com:acme/payments.git" }] }, null, 2)}\n`);
    recordRepos(["app-a", "payments"]);
    const given = utility(["intent", "add-repo", "payments", "--path", "mine/payments"]);
    expect(given.rc, given.out).toBe(0);
    const entry = /add (\{.*\}) to the "repos" list in aidlc\/repos\.local\.json\. Then add it again with no --path, and it is cloned there\./.exec(given.out)?.[1];
    expect(entry, given.out).toBeDefined();
    expect(existsSync(join(proj, "mine"))).toBe(false);
    writeFileSync(join(proj, "aidlc", "repos.local.json"), `{ "repos": [${entry}] }\n`);
    const again = utility(["intent", "add-repo", "payments"]);
    expect(again.rc, again.out).toBe(0);
    expect(existsSync(join(proj, "mine", "payments", "src", "api.ts"))).toBe(true);
    expect(repos()).toEqual(["app-a", "payments"]);
  });

  // The list's org makes no address: an entry with a name alone is asked for
  // its address, and git is never asked for github.com under the org. The trap
  // sends that address to a real repo, so a clone of it would go through.
  test("a repo repos.json lists by name alone, under an org, is asked for its address and nothing is cloned", () => {
    bareRepo("acme", "payments");
    insteadOf("git@github.com:acme/", "acme");
    const raw = '{\n  "org": "acme",\n  "repos": [\n    { "name": "app-a" },\n    { "name": "payments" }\n  ]\n}\n';
    writeFileSync(join(proj, "repos.json"), raw);
    const asked = gitTrace();
    const r = utility(["intent", "add-repo", "payments"], asked.env);
    expect(r.rc, r.out).not.toBe(0);
    expect(r.out).toContain('repos.json gives it no "url" to clone it from: add its "url" in repos.json, or in ');
    expect(r.out).toContain(" for your own copy, or give it with --url. Nothing was changed.");
    expect(r.out).not.toContain('"org"');
    expect(r.out).not.toContain("github.com");
    expect(asked.ranRemote()).toBe(false);
    expect(existsSync(join(proj, "payments"))).toBe(false);
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(audit()).not.toContain("**Added**: payments");
    expect(stagingLeft()).toEqual([]);
  });

  test("a team's clone adds the repo to the shared list in aidlc/, never a one-repo file at the root", () => {
    bareRepo("acme", "payments");
    insteadOf("git@github.com:acme/", "acme");
    const shared = '{\n  "org": "acme",\n  "repos": [\n    { "name": "app-a" }\n  ]\n}\n';
    writeFileSync(join(proj, "aidlc", "repos.json"), shared);
    // A repo the list does not name clones only from the address the person gives.
    const r = utility(["intent", "add-repo", "payments", "--url", "git@github.com:acme/payments.git"]);
    expect(r.rc, r.out).toBe(0);
    expect(existsSync(join(proj, "repos.json"))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8")) as { repos: Array<{ name: string }> };
    expect(manifest.repos.map((repo) => repo.name)).toEqual(["app-a", "payments"]);
  });

  test("from the person's --url, with no repos.json: a local path creates none and the line says so", () => {
    const bare = bareRepo("local", "payments");
    const r = utility(["intent", "add-repo", "payments", "--url", bare, "--person-words", "add payments from my local copy"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain(`Cloned payments from ${bare} and added it to this piece of work's repos.`);
    expect(r.out).toContain("This workspace has no repos.json, so a teammate's workspace does not get it by itself.");
    expect(existsSync(join(proj, "repos.json"))).toBe(false);
    expect(existsSync(join(proj, "payments", ".git"))).toBe(true);
    expect(audit()).toContain("**Person Words**: add payments from my local copy");
    expect(repos()).toEqual(["app-a", "payments"]);
  });

  test("a hosted --url creates repos.json listing it, with no org, without the credential, and no secret is printed or recorded", () => {
    bareRepo("acme", "payments");
    insteadOf("https://user:s3cret-tok@example.invalid/acme/", "acme");
    const r = utility([
      "intent", "add-repo", "payments", "--url", "https://user:s3cret-tok@example.invalid/acme/payments.git",
      "--person-words", "add payments from https://user:s3cret-tok@example.invalid/acme/payments.git",
    ]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("Cloned payments from https://***@example.invalid/acme/payments.git");
    expect(r.out).toContain(
      "repos.json is new: it lists payments. " +
        "Its address there leaves out the credential.",
    );
    const manifest = JSON.parse(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8"));
    expect(manifest).toEqual({ repos: [{ name: "payments", url: "https://example.invalid/acme/payments.git" }] });
    expect(r.out).not.toContain("s3cret-tok");
    expect(audit()).not.toContain("s3cret-tok");
    expect(audit()).toContain("**Person Words**: add payments from https://***@example.invalid/acme/payments.git");
    expect(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8")).not.toContain("s3cret-tok");
  });

  // The list a first add by address writes names no org, on any host; a later
  // add by name of a repo the list does not name must not make a github.com
  // address from that address's owner. The trap sends that made-up address to
  // a real local repo, so a clone of it would go through.
  test.each([
    ["a GitLab-style https address", "https://gitlab.example.invalid/code/"],
    ["an ssh address on another host", "git@git.example.invalid:code/"],
    ["a git:// address", "git://git.example.invalid/code/"],
    ["a github.com address", "https://github.com/code/"],
  ])("after a first add by %s, a repo the list does not name is asked for and nothing is cloned", (_shape, prefix) => {
    bareRepo("code", "storefront");
    insteadOf(prefix, "code");
    bareRepo("trap", "billing");
    insteadOf("git@github.com:code/", "trap");
    const first = gitTrace();
    const added = utility(["intent", "add-repo", "storefront", "--url", `${prefix}storefront.git`], first.env);
    expect(added.rc, added.out).toBe(0);
    expect(first.ranRemote()).toBe(true);
    expect(added.out).toContain("repos.json is new: it lists storefront.");
    const raw = readFileSync(join(proj, "aidlc", "repos.json"), "utf-8");
    expect(JSON.parse(raw)).toEqual({ repos: [{ name: "storefront", url: `${prefix}storefront.git` }] });

    const second = gitTrace();
    const r = utility(["intent", "add-repo", "billing", "--person-words", "add the billing repo too"], second.env);
    expect(r.rc, r.out).not.toBe(0);
    expect(r.out).toContain(notListedLine("billing"));
    expect(r.out).not.toContain("github.com:code/billing");
    expect(second.ranRemote()).toBe(false);
    expect(existsSync(join(proj, "billing"))).toBe(false);
    expect(repos()).toEqual(["app-a", "storefront"]);
    expect(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8")).toBe(raw);
    expect(audit()).not.toContain("**Added**: billing");
    expect(stagingLeft()).toEqual([]);
  });

  test("a team's own list: a repo it does not name is asked for, then cloned from the address the person gives", () => {
    bareRepo("acme", "payments");
    insteadOf("git@github.com:acme/", "acme");
    const raw = '{\n  // the team\'s repos\n  "org": "acme",\n  "repos": [\n    { "name": "app-a" }\n  ]\n}\n';
    writeFileSync(join(proj, "repos.json"), raw);
    const asked = gitTrace();
    const r = utility(["intent", "add-repo", "payments"], asked.env);
    expect(r.rc, r.out).not.toBe(0);
    expect(r.out).toContain(notListedLine("payments"));
    expect(asked.ranRemote()).toBe(false);
    expect(existsSync(join(proj, "payments"))).toBe(false);
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(audit()).not.toContain("**Added**: payments");

    const given = gitTrace();
    const added = utility(["intent", "add-repo", "payments", "--url", "git@github.com:acme/payments.git"], given.env);
    expect(added.rc, added.out).toBe(0);
    expect(given.ranRemote()).toBe(true);
    expect(added.out.trim()).toBe(
      "Cloned payments from git@github.com:acme/payments.git and added it to this piece of work's repos. " +
        "repos.json now lists it. Reverse Engineering will cover payments when it runs. You can remove it again any time.",
    );
    const manifest = readFileSync(join(proj, "repos.json"), "utf-8");
    expect(manifest).toContain("// the team's repos");
    expect(manifest).toContain('"url": "git@github.com:acme/payments.git"');
    expect(repos()).toEqual(["app-a", "payments"]);
  });

  test("a failed clone records nothing, says git's reason and the command to run by hand, and leaves no staging folder", () => {
    writeFileSync(join(proj, "repos.json"), '{ "org": "acme", "repos": [{ "name": "app-a" }] }\n');
    const missing = join(gitHome, "nowhere", "payments.git");
    const r = utility(["intent", "add-repo", "payments", "--url", missing]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(`Could not clone payments from ${missing}: `);
    expect(r.out).toContain(`Nothing was changed. To clone it yourself, run git clone -- "${missing}" "${join(proj, "payments")}", then add it again.`);
    expect(r.out).not.toContain("Cloning into");
    expect(repos()).toEqual(["app-a"]);
    expect(audit()).not.toContain("INTENT_REPOS_CHANGED");
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe('{ "org": "acme", "repos": [{ "name": "app-a" }] }\n');
    expect(existsSync(join(proj, "payments"))).toBe(false);
    expect(stagingLeft()).toEqual([]);
  });

  test("a failed clone of an address with a credential prints it masked", () => {
    const r = utility(["intent", "add-repo", "payments", "--url", "https://user:s3cret-tok@127.0.0.1:9/acme/payments.git"], { GIT_ALLOW_PROTOCOL: "file:https" });
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain("Could not clone payments from https://***@127.0.0.1:9/acme/payments.git: ");
    expect(r.out).not.toContain("not allowed");
    expect(r.out).toContain(`run git clone -- <the address with its credential> "${join(proj, "payments")}", then add it again.`);
    expect(r.out).not.toContain("s3cret-tok");
  });

  test("a failed clone of a repo repos.json puts on a branch names that branch in the command to run by hand", () => {
    const missing = join(gitHome, "nowhere", "payments.git");
    writeFileSync(
      join(proj, "repos.json"),
      `{ "org": "acme", "repos": [{ "name": "app-a" }, { "name": "payments", "url": ${JSON.stringify(missing)}, "branch": "release" }] }\n`,
    );
    const r = utility(["intent", "add-repo", "payments"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(`To clone it yourself, run git clone --branch release -- "${missing}" "${join(proj, "payments")}", then add it again.`);
  });

  // cmd.exe reads & | < > ^ inside double quotes as they are, as PowerShell,
  // bash and zsh do, and the pasted line runs git itself.
  test("a failed clone of an address with an & in a folder name prints it in double quotes, which every shell reads whole", () => {
    const missing = join(gitHome, "R&D", "payments.git");
    const r = utility(["intent", "add-repo", "payments", "--url", missing]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(`To clone it yourself, run git clone -- "${missing}" "${join(proj, "payments")}", then add it again.`);
  });

  // The words a shell makes of the command to run by hand: bash (Git Bash on
  // Windows) sets them as its arguments and prints them, and PowerShell, on
  // Windows, hands them to a script of the case's own in place of git, which
  // prints the words it got. Nothing runs the line. The address holds a space
  // and a variable's name, which nothing may expand.
  test.skipIf(gitBashSkipReason() !== null)("the command to clone by hand reaches git as its words in bash and PowerShell, an address with a $ and a space in it", () => {
    const missing = join(gitHome, "no where $AIDLC_UNSET_NAME", "payments.git");
    const r = utility(["intent", "add-repo", "payments", "--url", missing]);
    expect(r.rc).not.toBe(0);
    const command = /To clone it yourself, run git (clone .*), then add it again\./.exec(r.out)?.[1];
    expect(command, r.out).toBeDefined();
    const words = ["clone", "--", missing, join(proj, "payments")];
    const bash = spawnSync(process.platform === "win32" ? gitBashPath() : "bash", ["-c", `set -- ${command}; printf '%s\\0' "$@"`], { encoding: "utf-8" });
    expect(bash.stdout.split("\0").slice(0, -1), command).toEqual(words);
    if (process.platform === "win32") {
      const echo = join(mkdtempSync(join(gitHome, "echo-")), "words.ts");
      writeFileSync(echo, "console.log(JSON.stringify(process.argv.slice(2)));\n");
      const powershell = spawnSync("powershell", ["-NoProfile", "-Command", `& '${process.execPath}' '${echo}' ${command}`], { encoding: "utf-8" });
      expect(JSON.parse(powershell.stdout.trim() || "null"), command).toEqual(words);
    }
  });

  // git's ext transport runs the command its address names: GIT_ALLOW_PROTOCOL
  // naming ext, or the person's own protocol.ext.allow with no
  // GIT_ALLOW_PROTOCOL, never lets the clone run it.
  test.each([
    ["GIT_ALLOW_PROTOCOL naming ext", { GIT_ALLOW_PROTOCOL: "file:ext" }],
    ["the person's own protocol.ext.allow", { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.ext.allow", GIT_CONFIG_VALUE_0: "always" }],
  ])("a repo repos.json lists at an address git would run a command for is not cloned, with %s, and the command never runs", (_allows, env) => {
    const ext = extMarkerAddress(mkdtempSync(join(gitHome, "ext-")));
    const raw = `${JSON.stringify({ repos: [{ name: "app-a" }, { name: "payments", url: ext.address }] })}\n`;
    writeFileSync(join(proj, "repos.json"), raw);
    // The runner's own GIT_ALLOW_PROTOCOL would refuse ext before the person's setting is read.
    const runners = process.env.GIT_ALLOW_PROTOCOL;
    if (!("GIT_ALLOW_PROTOCOL" in env)) delete process.env.GIT_ALLOW_PROTOCOL;
    let r: { rc: number; out: string };
    try {
      r = utility(["intent", "add-repo", "payments"], env);
    } finally {
      if (runners === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = runners;
    }
    expect(r.rc).not.toBe(0);
    expect(existsSync(ext.marker), r.out).toBe(false);
    expect(r.out).toContain("Could not clone payments from ext::");
    expect(r.out).toContain("transport 'ext' not allowed");
    // The command git just refused is not handed to the person to run by hand.
    expect(r.out).toContain("Nothing was changed.");
    expect(r.out).not.toContain("To clone it yourself");
    expect(repos()).toEqual(["app-a"]);
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(existsSync(join(proj, "payments"))).toBe(false);
    expect(stagingLeft()).toEqual([]);
  });

  test("no repos.json and no --url: one line says what to give, and nothing changes", () => {
    const r = utility(["intent", "add-repo", "payments"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(notListedLine("payments"));
    expect(repos()).toEqual(["app-a"]);
    expect(stagingLeft()).toEqual([]);
  });

  test("a repos.json with no org that does not list the repo, and no --url: one line asks for the address, never an empty one", () => {
    const raw = `${JSON.stringify({ repos: [{ name: "app-a" }] })}\n`;
    writeFileSync(join(proj, "repos.json"), raw);
    const r = utility(["intent", "add-repo", "payments"]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(notListedLine("payments"));
    expect(r.out).not.toContain("undefined");
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(repos()).toEqual(["app-a"]);
    expect(stagingLeft()).toEqual([]);
  });

  // Kiro CLI's prompt hook runs a typed `/aidlc intent ...` itself, with no
  // agent between: the person's address and their quoted reason arrive whole.
  test("on Kiro CLI the typed command clones the repo through the prompt hook and keeps the quoted reason whole", () => {
    const bare = bareRepo("local", "payments");
    cpSync(join(REPO_ROOT, "dist", "kiro", ".kiro"), join(proj, ".kiro"), { recursive: true });
    const r = spawnSync(process.execPath, [join(proj, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), "verb-intercept"], {
      cwd: proj,
      input: JSON.stringify({
        prompt: `/aidlc intent add-repo payments --url ${bare} --reason "the consent API lives there"`,
        cwd: proj,
      }),
      encoding: "utf-8",
      env: { ...gitEnv(), CLAUDE_PROJECT_DIR: proj },
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toContain(`Cloned payments from ${bare} and added it to this piece of work's repos.`);
    expect(existsSync(join(proj, "payments", "src", "api.ts"))).toBe(true);
    expect(repos()).toEqual(["app-a", "payments"]);
    expect(audit()).toContain("**Reason**: the consent API lives there\n");
  });

  test("a repo repos.json declares but nobody cloned is cloned from its own entry; repos.json is left as it is", () => {
    bareRepo("acme", "payments");
    const raw = `{ "org": "elsewhere", "repos": [{ "name": "app-a" }, { "name": "payments", "url": ${JSON.stringify(join(gitHome, "remotes", "acme", "payments.git"))} }] }\n`;
    writeFileSync(join(proj, "repos.json"), raw);
    const r = utility(["intent", "add-repo", "payments"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).not.toContain("repos.json now lists it");
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(existsSync(join(proj, "payments", ".git"))).toBe(true);
  });

  test("a repo repos.json puts in a folder whose name starts with a dot is not cloned: the line says why and where your own path goes, and nothing changes", () => {
    const bare = bareRepo("acme", "payments");
    const raw = `${JSON.stringify({ repos: [{ name: "app-a" }, { name: "payments", url: bare, path: ".kiro/payments" }] })}\n`;
    writeFileSync(join(proj, "repos.json"), raw);
    const trace = gitTrace();
    const r = utility(["intent", "add-repo", "payments"], trace.env);
    expect(r.rc, r.out).not.toBe(0);
    expect(r.out).toContain(
      `payments is not at ${repoDir(proj, "payments").replaceAll("\\", "/")}, where repos.json puts it, and AI-DLC does not clone it there: ` +
        ".kiro starts with a dot, and folders like that are where tools keep their own settings. " +
        "To have your copy there, or anywhere else, give its path in aidlc/repos.local.json. Nothing was changed.",
    );
    expect(existsSync(join(proj, ".kiro"))).toBe(false);
    expect(trace.ranRemote()).toBe(false);
    expect(stagingLeft()).toEqual([]);
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(repos()).toEqual(["app-a"]);
    expect(audit()).not.toContain("INTENT_REPOS_CHANGED");
  });

  // The folder holds the project's own files (here standing for the tools a
  // harness folder carries): the add writes the generated files as
  // workspace-sync does, so the managed .gitignore block never hides them. A
  // place with nothing there keeps its entry.
  test("a repo the list puts where a folder that is no checkout holds its place stays out of the .gitignore block and aidlc.code-workspace when another repo is cloned", () => {
    const bare = bareRepo("acme", "payments");
    mkdirSync(join(proj, ".claude", "tools"), { recursive: true });
    writeFileSync(join(proj, ".claude", "tools", "aidlc-x.ts"), "export const x = 1;\n");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({
      repos: [
        { name: "app-a" },
        { name: "payments", url: bare },
        { name: "tools", url: bare, path: ".claude/tools" },
        { name: "docs", url: bare, path: ".kiro/docs" },
      ],
    })}\n`);
    const r = utility(["intent", "add-repo", "payments"]);
    expect(r.rc, r.out).toBe(0);
    expect(existsSync(join(proj, "payments", ".git"))).toBe(true);
    expect(readdirSync(join(proj, ".claude", "tools"))).toEqual(["aidlc-x.ts"]);
    const ignore = readFileSync(join(proj, ".gitignore"), "utf-8");
    expect(ignore).toContain("/payments/\n");
    expect(ignore).not.toContain("/.claude/tools/");
    expect(ignore).toContain("/.kiro/docs/\n");
    const folders = (JSON.parse(readFileSync(join(proj, "aidlc.code-workspace"), "utf-8")) as { folders: Array<{ path: string }> }).folders;
    expect(folders.map((folder) => folder.path)).toEqual([".", "app-a", "payments", ".kiro/docs"]);
  });

  test("a repo the list puts where a folder that is no checkout holds its place stays out of the .gitignore block and aidlc.code-workspace when another repo is added by its folder", () => {
    mkdirSync(join(proj, ".claude", "tools"), { recursive: true });
    writeFileSync(join(proj, ".claude", "tools", "aidlc-x.ts"), "export const x = 1;\n");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }, { name: "tools", path: ".claude/tools" }] })}\n`);
    mkdirSync(join(proj, "vendor", "lib"), { recursive: true });
    git(join(proj, "vendor", "lib"), ["init", "-q"]);
    const r = utility(["intent", "add-repo", "lib", "--path", "vendor/lib"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["app-a", "lib"]);
    const ignore = readFileSync(join(proj, ".gitignore"), "utf-8");
    expect(ignore).toContain("/vendor/lib/\n");
    expect(ignore).not.toContain("/.claude/tools/");
    const folders = (JSON.parse(readFileSync(join(proj, "aidlc.code-workspace"), "utf-8")) as { folders: Array<{ path: string }> }).folders;
    expect(folders.map((folder) => folder.path)).toEqual([".", "app-a", "vendor/lib"]);
  });

  // A place that cannot be looked at (here a file where its folder would be)
  // never stops the add: its entry stays, as for a place with nothing there.
  test("a repo the list puts below a file instead of a folder keeps its entry, and adding another repo still clones and installs it", () => {
    const bare = bareRepo("acme", "payments");
    writeFileSync(join(proj, ".claude"), "not a folder\n");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({
      repos: [{ name: "app-a" }, { name: "payments", url: bare }, { name: "tools", url: bare, path: ".claude/tools" }],
    })}\n`);
    const r = utility(["intent", "add-repo", "payments"]);
    expect(r.rc, r.out).toBe(0);
    expect(existsSync(join(proj, "payments", ".git"))).toBe(true);
    expect(repos()).toEqual(["app-a", "payments"]);
    expect(stagingLeft()).toEqual([]);
    const ignore = readFileSync(join(proj, ".gitignore"), "utf-8");
    expect(ignore).toContain("/payments/\n");
    expect(ignore).toContain("/.claude/tools/\n");
  });

  // x2783-f3: a workspace that keeps its repos under src/; the person says to
  // clone notify from an address into src/notify. The add clones it there and
  // repos.json keeps the address with the folder, so a teammate's clone gets it.
  test("--path with --url: cloned into the folder the person named, and repos.json keeps the address with it", () => {
    const bare = bareRepo("local", "notify");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`);
    const r = utility(["intent", "add-repo", "notify", "--path", "src/notify", "--url", bare]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out.trim()).toBe(
      `Cloned notify from ${bare} and added it to this piece of work's repos. repos.json now lists notify at src/notify. ` +
        "Reverse Engineering will cover notify when it runs. You can remove it again any time.",
    );
    expect(existsSync(join(proj, "src", "notify", "src", "api.ts"))).toBe(true);
    expect(existsSync(join(proj, "notify"))).toBe(false);
    expect(JSON.parse(readFileSync(join(proj, "repos.json"), "utf-8")).repos).toEqual([
      { name: "app-a" },
      { name: "notify", path: "src/notify", url: bare },
    ]);
    expect(repos()).toEqual(["app-a", "notify"]);
    const rows = audit();
    expect(rows).toContain(`**Cloned From**: ${bare}`);
    expect(rows).toContain("**Listed At**: src/notify");
    expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toContain("/src/notify/\n");
    expect(stagingLeft()).toEqual([]);
  });

  // A staging folder an earlier add left beside a folder outside the workspace
  // (a run stopped mid-clone): the next add of that repo says it after its own
  // line, with where it is, and leaves it for the person to delete.
  test("--path outside the workspace with --url: a staging folder an earlier add left there is said after the add's line, and kept", () => {
    const bare = bareRepo("local", "notify");
    const away = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-t-add-away-")));
    try {
      const left = join(away, ".aidlc-workspace-sync-clone-notify-Ab12Cd");
      mkdirSync(left);
      writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`);
      const r = utility(["intent", "add-repo", "notify", "--path", join(away, "notify").replace(/\\/g, "/"), "--url", bare]);
      expect(r.rc, r.out).toBe(0);
      expect(existsSync(join(away, "notify", ".git"))).toBe(true);
      expect(r.out.trim().split("\n").at(-1)).toBe(
        `AI-DLC could not remove the temporary folder ${left} it made to clone notify; nothing in it is needed, so you can delete it.`,
      );
      expect(existsSync(left)).toBe(true);
    } finally {
      rmSync(away, { recursive: true, force: true });
    }
  });

  // In a chat the agent may not pass a command's own output on, so the line
  // rides the chat's next step, which the agent says, and is said once there.
  test("from a chat: a staging folder an earlier add left is kept for the reply the turn ends on, not only printed", () => {
    const bare = bareRepo("local", "notify");
    const away = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-t-add-away-")));
    try {
      const left = join(away, ".aidlc-workspace-sync-clone-notify-Ab12Cd");
      mkdirSync(left);
      writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`);
      personSays("clone notify into the folder beside the workspace");
      const r = utility(["intent", "add-repo", "notify", "--path", join(away, "notify").replace(/\\/g, "/"), "--url", bare], {
        // Claude Code names the chat a command runs in by its id and its own live process.
        CLAUDE_CODE_SESSION_ID: SESSION,
        CLAUDE_PID: String(process.pid),
        CLAUDE_PROJECT_DIR: proj,
      });
      expect(r.rc, r.out).toBe(0);
      const said = `AI-DLC could not remove the temporary folder ${left} it made to clone notify; nothing in it is needed, so you can delete it.`;
      expect(r.out).not.toContain(said);
      const kept = readFileSync(join(proj, "aidlc", ".aidlc-engine", "sessions", `${SESSION}.person-lines`), "utf-8");
      expect(kept).toContain(JSON.stringify(said).slice(1, -1));
      // Kept for the reply: the turn's decision log carries it too, and it is never dropped by age.
      expect((JSON.parse(kept) as { lines: Array<{ line: string; reply?: boolean }> }).lines.find((entry) => entry.line === said)?.reply).toBe(true);
      expect(existsSync(left)).toBe(true);
    } finally {
      rmSync(away, { recursive: true, force: true });
    }
  });

  // The clone's own hook leaves a folder git cannot let go of and fails the
  // clone: the refusal never says nothing was changed while its folder is left.
  // chmod does not lock a file on Windows, and root opens any folder.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a clone that fails and leaves its staging folder: the refusal says nothing in the workspace was changed, then the line",
    () => {
      const bare = bareRepo("local", "notify");
      const away = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-t-add-away-")));
      const template = join(away, "template");
      mkdirSync(join(template, "hooks"), { recursive: true });
      writeFileSync(join(template, "hooks", "post-checkout"), "#!/bin/sh\nmkdir -p held && echo x > held/f && chmod 555 held\nexit 1\n", {
        mode: 0o755,
      });
      let stage: string | undefined;
      try {
        writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`);
        const r = utility(["intent", "add-repo", "notify", "--path", join(away, "notify").replace(/\\/g, "/"), "--url", bare], {
          GIT_TEMPLATE_DIR: template,
        });
        stage = readdirSync(away).find((name) => name.startsWith(".aidlc-workspace-sync-clone-notify-"));
        expect(r.rc, r.out).not.toBe(0);
        expect(stage, readdirSync(away).join(", ")).toBeDefined();
        expect(r.out).toContain(". Nothing in the workspace was changed. To clone it yourself, run ");
        expect(r.out).not.toContain("Nothing was changed");
        expect(r.out.trim().split("\n").at(-1)).toBe(
          `AI-DLC could not remove the temporary folder ${join(away, stage ?? "")} it made to clone notify; nothing in it is needed, so you can delete it.`,
        );
      } finally {
        const held = join(away, stage ?? "", "notify", "held");
        if (stage !== undefined && existsSync(held)) chmodSync(held, 0o755);
        rmSync(away, { recursive: true, force: true });
      }
    },
  );

  test("--path to a checkout already there with --url: repos.json keeps the address, the credential left out", () => {
    bareRepo("acme", "notify");
    insteadOf("https://user:s3cret-tok@example.invalid/acme/", "acme");
    const address = "https://user:s3cret-tok@example.invalid/acme/notify.git";
    const cloned = spawnSync("git", ["clone", "-q", address, join(proj, "src", "notify")], { encoding: "utf-8", env: gitEnv() });
    expect(cloned.status, cloned.stderr).toBe(0);
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`);
    const r = utility(["intent", "add-repo", "notify", "--path", "src/notify", "--url", address]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain(
      "Added notify to this piece of work's repos. repos.json now lists notify at src/notify. " +
        "Its address there leaves out the credential.",
    );
    expect(JSON.parse(readFileSync(join(proj, "repos.json"), "utf-8")).repos).toEqual([
      { name: "app-a" },
      { name: "notify", path: "src/notify", url: "https://example.invalid/acme/notify.git" },
    ]);
    expect(r.out).not.toContain("s3cret-tok");
    expect(audit()).not.toContain("s3cret-tok");
  });

  // x2783-f3 r1a: the agent added two checkouts by their folders with no
  // address given; repos.json listed paths only, so a teammate's clone had
  // nothing to clone them from. The address each one's origin points to is kept.
  test("--path to a checkout with an origin and no --url: repos.json keeps the origin's address, the credential left out", () => {
    const dir = join(proj, "src", "storefront");
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q"]);
    git(dir, ["remote", "add", "origin", "https://user:s3cret-tok@example.invalid/acme/storefront.git"]);
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`);
    const r = utility(["intent", "add-repo", "storefront", "--path", "src/storefront"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain(
      "repos.json now lists storefront at src/storefront. Its address there leaves out the credential.",
    );
    expect(JSON.parse(readFileSync(join(proj, "repos.json"), "utf-8")).repos).toEqual([
      { name: "app-a" },
      { name: "storefront", path: "src/storefront", url: "https://example.invalid/acme/storefront.git" },
    ]);
    expect(r.out).not.toContain("s3cret-tok");
    expect(audit()).not.toContain("s3cret-tok");
  });

  test("--path to a folder in the way with --url: one line names the way on, and nothing changes", () => {
    const bare = bareRepo("local", "notify");
    mkdirSync(join(proj, "src", "notify"), { recursive: true });
    writeFileSync(join(proj, "src", "notify", "notes.txt"), "not a repo\n");
    const raw = `${JSON.stringify({ repos: [{ name: "app-a" }] }, null, 2)}\n`;
    writeFileSync(join(proj, "repos.json"), raw);
    const r = utility(["intent", "add-repo", "notify", "--path", "src/notify", "--url", bare]);
    expect(r.rc).not.toBe(0);
    expect(r.out).toContain(
      "intent add-repo refused: src/notify is already there and is not a Git checkout, so notify cannot be cloned into it. " +
        "Give another folder, or move that one aside and add it again. Nothing was changed.",
    );
    expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(raw);
    expect(repos()).toEqual(["app-a"]);
    expect(stagingLeft()).toEqual([]);
  });
});

// Work that records no repos works on the workspace folder itself (x2783-s11,
// x2783-s6). Before Construction it gains repos where they are, from the folder
// the person named (--path, which repos.json then lists) or where repos.json
// puts them; once Construction has written, its Units' files are read against
// the workspace folder, so add-repo names add-checkout as the way on and that
// lands. Each refusal names a way on, and following it never meets the same
// refusal again.
describe("work that records no repos", () => {
  let beside: string;
  beforeEach(() => {
    resetAidlcEnv();
    gitHome = mkdtempSync(join(tmpdir(), "aidlc-add-repo-git-"));
    gitConfig = join(gitHome, "gitconfig");
    writeFileSync(gitConfig, "[user]\n\temail = t@t\n\tname = t\n[init]\n\tdefaultBranch = main\n");
    proj = createTestProject();
    seedStateFile(proj, "state-mid-ideation.md");
    // The lead's workspace is a clone of its own, as a team's is.
    git(proj, ["init", "-q"]);
    recordRepos([]);
    beside = mkdtempSync(join(dirname(proj), "beside-"));
  });

  afterEach(() => {
    cleanupTestProject(proj);
    cleanupTestProject(gitHome);
    cleanupTestProject(beside);
  });

  // A checkout beside the workspace, and the path to it as the person says it.
  function besideRepo(name: string): string {
    const dir = join(beside, name);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "index.ts"), "export const x = 1;\n");
    git(dir, ["init", "-q"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "seed"]);
    return relative(proj, dir).replaceAll("\\", "/");
  }

  // A new list goes in aidlc/, which every test project has.
  function manifest(): { repos: Array<{ name: string; path?: string; url?: string }> } {
    return JSON.parse(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8"));
  }

  // The workspace's name in the list: the one its code knowledge already has, its folder's.
  function own(): string {
    return basename(proj);
  }

  function reposRows(): string[] {
    return audit().split("\n## ").filter((block) => block.includes("INTENT_REPOS_CHANGED"));
  }

  describe("its first repo lists the workspace folder beside it", () => {
    test("by a path: repos.json lists both, the work records both, the two rows, one line, one offer to commit the list", () => {
      git(proj, ["remote", "add", "origin", "https://tok@example.invalid/acme/shop.git"]);
      const billing = besideRepo("billing");
      const added = utility(["intent", "add-repo", "billing", "--path", billing]);
      expect(added.rc, added.out).toBe(0);
      expect(manifest()).toEqual({ repos: [{ name: "billing", path: billing }, { name: own(), path: ".", url: "https://example.invalid/acme/shop.git" }] });
      expect(repos()).toEqual(["billing", own()].sort());
      expect(added.out).toBe(
        `Added billing (at ${billing}) to this piece of work's repos. The work still covers ${own()}, the workspace folder itself, ` +
          "and repos.json lists both. Reverse Engineering will cover billing when it runs. You can remove it again any time.\n",
      );
      const rows = reposRows();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatch(/\*\*Added\*\*: billing$/m);
      expect(rows[0]).toMatch(/\*\*Repos\*\*: billing$/m);
      expect(rows[1]).toMatch(new RegExp(`\\*\\*Added\\*\\*: ${own()}$`, "m"));
      expect(rows[1]).toMatch(/\*\*Listed At\*\*: \.$/m);
      expect(rows[1]).toMatch(new RegExp(`\\*\\*Repos\\*\\*: ${["billing", own()].sort().join(", ")}$`, "m"));
      expect(reposCommitOffer(proj, false)?.question).toBe(
        `repos.json now lists billing and ${own()}. Want me to commit AI-DLC's notes on the work, the list included, with the commit message below?`,
      );
      // The workspace added again by its folder changes nothing, so no second offer is put.
      const list = readFileSync(join(proj, "aidlc", "repos.json"), "utf-8");
      const again = utility(["intent", "add-repo", own(), "--path", "."]);
      expect(again.rc, again.out).toBe(0);
      expect(again.out).toBe(`${own()} is already one of this piece of work's repos; nothing changed.\n`);
      expect(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8")).toBe(list);
      expect(reposRows()).toHaveLength(2);
      // A later add adds that repo alone.
      const docs = besideRepo("docs");
      const later = utility(["intent", "add-repo", "docs", "--path", docs]);
      expect(later.rc, later.out).toBe(0);
      expect(later.out).toContain(`Added docs to this piece of work's repos. repos.json now lists docs at ${docs}.`);
      expect(repos()).toEqual(["billing", "docs", own()].sort());
      expect(manifest().repos.map((repo) => repo.name)).toEqual(["billing", own(), "docs"]);
    });

    test("by a hosted address it clones: both listed, the clone's address without its credential, said in the clone's form", () => {
      bareRepo("acme", "payments");
      insteadOf("https://user:s3cret-tok@example.invalid/acme/", "acme");
      const added = utility(["intent", "add-repo", "payments", "--url", "https://user:s3cret-tok@example.invalid/acme/payments.git"]);
      expect(added.rc, added.out).toBe(0);
      expect(manifest()).toEqual({ repos: [{ name: "payments", url: "https://example.invalid/acme/payments.git" }, { name: own(), path: "." }] });
      expect(repos()).toEqual(["payments", own()].sort());
      expect(added.out).toContain(
        "Cloned payments from https://***@example.invalid/acme/payments.git and added it to this piece of work's repos. " +
          `The work still covers ${own()}, the workspace folder itself, and repos.json lists both. ` +
          "payments's address in repos.json leaves out the credential.",
      );
      expect(added.out).not.toContain("s3cret-tok");
      expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toContain("/payments/");
    });

    test("by an address that is not a hosted one: the list is written all the same, the credential never in it, and no line that there is none", () => {
      bareRepo("flat", "lib");
      insteadOf("https://user:s3cret-tok@example.invalid/", "flat");
      const added = utility(["intent", "add-repo", "lib", "--url", "https://user:s3cret-tok@example.invalid/lib.git"]);
      expect(added.rc, added.out).toBe(0);
      expect(manifest()).toEqual({ repos: [{ name: "lib", url: "https://example.invalid/lib.git" }, { name: own(), path: "." }] });
      expect(readFileSync(join(proj, "aidlc", "repos.json"), "utf-8")).not.toContain("s3cret-tok");
      expect(repos()).toEqual(["lib", own()].sort());
      expect(added.out).toContain(`The work still covers ${own()}, the workspace folder itself, and repos.json lists both.`);
      expect(added.out).toContain("lib's address in repos.json leaves out the credential.");
      expect(added.out).not.toContain("has no repos.json");
      expect(existsSync(join(proj, "aidlc.code-workspace"))).toBe(true);
    });

    test("a repo cloned inside it, with no path: the same install as a path add, and no place said for it", () => {
      const web = join(proj, "web");
      mkdirSync(join(web, "src"), { recursive: true });
      writeFileSync(join(web, "src", "page.ts"), "export const page = 1;\n");
      git(web, ["init", "-q"]);
      git(web, ["add", "-A"]);
      git(web, ["commit", "-qm", "seed"]);
      git(web, ["remote", "add", "origin", "git@example.invalid:acme/web.git"]);
      const added = utility(["intent", "add-repo", "web"]);
      expect(added.rc, added.out).toBe(0);
      expect(manifest()).toEqual({ repos: [{ name: "web", url: "git@example.invalid:acme/web.git" }, { name: own(), path: "." }] });
      expect(repos()).toEqual(["web", own()].sort());
      expect(added.out).toContain(
        `Added web to this piece of work's repos. The work still covers ${own()}, the workspace folder itself, and repos.json lists both.`,
      );
      expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toContain("/web/");
      const folders = (JSON.parse(readFileSync(join(proj, "aidlc.code-workspace"), "utf-8")) as { folders: Array<{ path: string }> }).folders;
      expect(folders.map((folder) => folder.path).sort()).toEqual([".", "web"]);
    });

    test("a repos.json that already lists the workspace under a name of the person's: kept, and that name recorded", () => {
      const api = besideRepo("checkout-api");
      const list = `${JSON.stringify({ repos: [{ name: "workshop", path: "." }, { name: "checkout-api", path: api }] })}\n`;
      writeFileSync(join(proj, "repos.json"), list);
      const added = utility(["intent", "add-repo", "checkout-api"]);
      expect(added.rc, added.out).toBe(0);
      expect(readFileSync(join(proj, "repos.json"), "utf-8")).toBe(list);
      expect(repos()).toEqual(["checkout-api", "workshop"]);
      expect(added.out).toContain("The work still covers workshop, the workspace folder itself, and repos.json lists both.");
    });

    test("a repos.json with comments and other repos: kept, and the workspace listed once", () => {
      const api = besideRepo("checkout-api");
      writeFileSync(join(proj, "repos.json"), `{\n  // The team's repos.\n  "repos": [\n    { "name": "other", "path": "../other" }\n  ]\n}\n`);
      const added = utility(["intent", "add-repo", "checkout-api", "--path", api]);
      expect(added.rc, added.out).toBe(0);
      const text = readFileSync(join(proj, "repos.json"), "utf-8");
      expect(text).toContain("// The team's repos.");
      expect(text.split('"path": "."').length).toBe(2);
      expect(repos()).toEqual(["checkout-api", own()].sort());
    });

    test("a repos.json entry already named as the workspace but at another place: nothing listed under that name, the add as before", () => {
      const api = besideRepo("checkout-api");
      writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: own(), path: "../elsewhere" }] })}\n`);
      const added = utility(["intent", "add-repo", "checkout-api", "--path", api]);
      expect(added.rc, added.out).toBe(0);
      expect(repos()).toEqual(["checkout-api"]);
      expect(added.out).toContain(`Added checkout-api (at ${api}) to this piece of work's repos. repos.json now lists checkout-api at ${api}.`);
      expect(added.out).not.toContain("until now it worked on the workspace folder itself");
      expect(JSON.parse(readFileSync(join(proj, "repos.json"), "utf-8")).repos.map((repo: { path?: string }) => repo.path)).toEqual(["../elsewhere", api]);
    });

    test("after Units Generation is approved, the Units line names the new repo only", () => {
      unitsApproved("relaxed");
      const billing = besideRepo("billing");
      const added = utility(["intent", "add-repo", "billing", "--path", billing]);
      expect(added.rc, added.out).toBe(0);
      expect(added.out).toContain("Units Generation was approved before this change: carrying on with its Units and billing added.");
      expect(added.out).not.toContain(`${own()} added`);
    });
  });

  test("repos beside the workspace and no repos.json: the refusal names --path, and the folders the person named are recorded", () => {
    const api = besideRepo("checkout-api");
    const billing = besideRepo("billing");
    const refused = utility(["intent", "add-repo", "checkout-api"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain(notListedLine("checkout-api"));
    expect(repos()).toEqual([]);
    expect(existsSync(join(proj, "repos.json"))).toBe(false);
    const added = utility(["intent", "add-repo", "checkout-api", "--path", api]);
    expect(added.rc, added.out).toBe(0);
    expect(repos()).toEqual(["checkout-api", own()].sort());
    expect(added.out).toBe(
      `Added checkout-api (at ${api}) to this piece of work's repos. The work still covers ${own()}, the workspace folder itself, ` +
        "and repos.json lists both. Reverse Engineering will cover checkout-api when it runs. You can remove it again any time.\n",
    );
    expect(manifest()).toEqual({ repos: [{ name: "checkout-api", path: api }, { name: own(), path: "." }] });
    // workspace-sync's own install: the managed block and the editor's workspace follow repos.json.
    expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toContain("aidlc workspace-sync managed");
    expect(existsSync(join(proj, "aidlc.code-workspace"))).toBe(true);
    // The second one in its Windows spelling reads the same on every platform.
    const second = utility(["intent", "add-repo", "billing", "--path", billing.replaceAll("/", "\\")]);
    expect(second.rc, second.out).toBe(0);
    expect(repos()).toEqual(["billing", "checkout-api", own()].sort());
    expect(second.out).toContain(`Added billing to this piece of work's repos. repos.json now lists billing at ${billing}.`);
    expect(manifest().repos).toEqual([{ name: "checkout-api", path: api }, { name: own(), path: "." }, { name: "billing", path: billing }]);
    // The way on was followed once: the same add says it is done, never the refusal again.
    const again = utility(["intent", "add-repo", "checkout-api"]);
    expect(again.rc, again.out).toBe(0);
    expect(again.out).toContain("checkout-api is already one of this piece of work's repos; nothing changed.");
  });

  test("a repos.json the person wrote with the path: the add needs no flag", () => {
    const api = besideRepo("checkout-api");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "checkout-api", path: api }] })}\n`);
    const r = utility(["intent", "add-repo", "checkout-api"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["checkout-api", own()].sort());
    expect(r.out).toContain(`Added checkout-api (at ${api}) to this piece of work's repos. The work still covers ${own()}, the workspace folder itself,`);
    expect(r.out).not.toContain("repos.json now lists");
    expect(JSON.parse(readFileSync(join(proj, "repos.json"), "utf-8"))).toEqual({ repos: [{ name: "checkout-api", path: api }, { name: own(), path: "." }] });
  });

  test("a repo repos.json maps to the workspace folder itself changes nothing", () => {
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "workshop", path: "." }] })}\n`);
    const r = utility(["intent", "add-repo", "workshop"]);
    expect(r.rc, r.out).toBe(0);
    expect(r.out).toContain("workshop is the workspace folder itself, which this piece of work already works on; nothing changed.");
    expect(repos()).toEqual([]);
    expect(audit()).not.toContain("INTENT_REPOS_CHANGED");
  });

  test("the add's undo before Construction: removing it leaves the work on the workspace folder, which it records", () => {
    const api = besideRepo("checkout-api");
    expect(utility(["intent", "add-repo", "checkout-api", "--path", api]).rc).toBe(0);
    const r = utility(["intent", "remove-repo", "checkout-api"]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual([own()]);
    expect(r.out).toContain("Removed checkout-api from this piece of work's repos. Its folder stays, and so does its line in repos.json");
    const none = utility(["intent", "remove-repo", "checkout-api"]);
    expect(none.rc, none.out).toBe(0);
    expect(none.out).toContain(`checkout-api is not one of this piece of work's repos (${own()}); nothing changed.`);
  });

  test("a --path that is not a checkout, or that repos.json maps elsewhere: nothing is written", () => {
    const api = besideRepo("checkout-api");
    mkdirSync(join(beside, "plain"));
    const plain = relative(proj, join(beside, "plain")).replaceAll("\\", "/");
    const notRepo = utility(["intent", "add-repo", "checkout-api", "--path", plain]);
    expect(notRepo.rc).not.toBe(0);
    expect(notRepo.out).toContain(`${plain} is not a Git checkout (no .git entry there).`);
    expect(existsSync(join(proj, "repos.json"))).toBe(false);
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "checkout-api", path: api }] })}\n`);
    const elsewhere = utility(["intent", "add-repo", "checkout-api", "--path", plain]);
    expect(elsewhere.rc).not.toBe(0);
    expect(elsewhere.out).toContain(`repos.json puts checkout-api at ${api}, not ${plain}.`);
    expect(repos()).toEqual([]);
  });

  test("an absolute --path is said as a path on this machine", () => {
    besideRepo("checkout-api");
    const absolute = join(beside, "checkout-api").replaceAll("\\", "/");
    const r = utility(["intent", "add-repo", "checkout-api", "--path", absolute]);
    expect(r.rc, r.out).toBe(0);
    expect(repos()).toEqual(["checkout-api", own()].sort());
    expect(r.out).toContain(`${absolute} is a path on this machine; on a computer that has checkout-api elsewhere, its path there goes in aidlc/repos.local.json.`);
  });

  test("set-repos: the first set before Construction; --all keeps the workspace folder and changes nothing", () => {
    const api = besideRepo("checkout-api");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "checkout-api", path: api }] })}\n`);
    const all = utility(["intent", "set-repos", "--all"]);
    expect(all.rc, all.out).toBe(0);
    expect(all.out).toContain("This piece of work records no repos: it works on the workspace folder itself. Nothing changed.");
    const set = utility(["intent", "set-repos", "checkout-api"]);
    expect(set.rc, set.out).toBe(0);
    expect(repos()).toEqual(["checkout-api"]);
  });

  test("x2783-s6: after the Units exist, mid-Construction, a Unit that also changes a repo beside the workspace: add-checkout is the way on, and the earlier Unit's files read as before", () => {
    const docs = besideRepo("tally-docs");
    writeFileSync(join(proj, "repos.json"), `${JSON.stringify({ repos: [{ name: "tally-docs", path: docs }] })}\n`);
    unitsApproved("relaxed");
    // The first Unit's Code Generation wrote the workshop's own code, in the workspace folder.
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "list.ts"), "export const list = 1;\n");
    const stage = join(seededRecordDir(proj), "construction", "alpha", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({ stage: "code-generation", unit: "alpha", version: 1, writes: [{ path: "src/list.ts" }] })}\n`);
    const before = readUnitSourceManifest(proj, "code-generation", "alpha");
    expect(before.ok).toBe(true);
    const refused = utility(["intent", "add-repo", "tally-docs"]);
    expect(refused.rc).not.toBe(0);
    expect(refused.out).toContain(
      "intent add-repo refused: this piece of work keeps its code in the workspace folder itself and Construction has started, " +
        "so it records no repos from here. To have the review and its checks cover tally-docs too, run `",
    );
    expect(refused.out).toContain(`intent add-checkout ${docs}\``);
    expect(repos()).toEqual([]);
    // The way on lands, and the earlier Unit's files are read as they were.
    const checkout = utility(["intent", "add-checkout", docs]);
    expect(checkout.rc, checkout.out).toBe(0);
    expect(checkout.out).toContain(`Recorded ${docs} for this piece of work's review`);
    expect(readUnitSourceManifest(proj, "code-generation", "alpha")).toEqual(before);
    expect(repos()).toEqual([]);
    const set = utility(["intent", "set-repos", "tally-docs"]);
    expect(set.rc).not.toBe(0);
    expect(set.out).toContain("intent set-repos refused: this piece of work keeps its code in the workspace folder itself");
  });
});
