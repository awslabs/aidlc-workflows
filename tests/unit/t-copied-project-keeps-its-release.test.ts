// covers: tool:aidlc-init, function:teamRuleFolders, function:teamFileSeed
//
// A copied project's own tool never refreshes the project from a native aidlc
// install on the same machine: that release's files would move the project to
// whatever release the install holds and swap its hooks to the native `aidlc`
// command (troubleshooting, the "workspace shell ready" row). With no --from the
// copy takes its own route, the download of its own release (asked at a
// terminal, named with --download in a script), whatever the native install
// holds. A runtime root named in AIDLC_RUNTIME_ROOT is still used as named.
//
// The team's rule files: the copy runtime leaves team.md and project.md out, so
// a copy never replaces the team's own, and the project gets them at its first
// piece of work. From then on every stage is handed them, through a refresh
// too, in a chat left open across it and in a new one, and a helper a stage
// starts gets them from the stage-rules hook. A stage asked for on its own
// before any work still starts. Native is as it was. On a copy, after that
// first piece of work, one gone from the project stops the stage with an offer
// to bring it back: from the last commit, or AI-DLC's starting copy where git
// has none.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyChannelOmits, projectionFiles, walkFiles } from "../../core/tools/aidlc-distribution.ts";
import { AIDLC_VERSION } from "../../core/tools/aidlc-version.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { serveReleaseFixture, writeReleaseFixture } from "../harness/release-fixture.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const HARNESS_DIR = { claude: ".claude", codex: ".codex", kiro: ".kiro" } as const;
type Harness = keyof typeof HARNESS_DIR;
const temporary: string[] = [];

afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function temp(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  temporary.push(path);
  return path;
}

function stampPath(root: string, harness: Harness): string {
  return join(root, HARNESS_DIR[harness], "tools", "data", "aidlc-stamp.json");
}

function stampOf(root: string, harness: Harness): string {
  return JSON.parse(readFileSync(stampPath(root, harness), "utf-8")).frameworkVersion;
}

function restamp(root: string, harness: Harness, version: string): void {
  const path = stampPath(root, harness);
  writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf-8")), frameworkVersion: version }, null, 2)}\n`);
}

// A machine of its own: home, config homes and the native install root, with
// nothing of this process's AI-DLC or host environment carried over.
function machine(extra: Record<string, string> = {}): { root: string; env: NodeJS.ProcessEnv } {
  const root = temp("aidlc-t-copy-keeps-machine-");
  for (const dir of ["home", "config", "data", "claude", "bin", join("share", "aidlc")]) mkdirSync(join(root, dir), { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (/^(AIDLC_|AWS_AIDLC_|CLAUDE|KIRO_|CODEX_)/.test(name)) delete env[name];
  return {
    root,
    env: {
      ...env,
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      AIDLC_INSTALL_ROOT: join(root, "share", "aidlc"),
      AIDLC_BIN_DIR: join(root, "bin"),
      ...extra,
    },
  };
}

// What the native installer leaves: the release's native runtime under
// versions/<version>/runtime/<harness> and the active-executable pointer.
function installNative(root: string, version: string, harnesses: Harness[]): void {
  const versionRoot = join(root, "share", "aidlc", "versions", version);
  for (const harness of harnesses) {
    const runtime = join(versionRoot, "runtime", harness);
    cpSync(join(REPO_ROOT, "dist-release", harness), runtime, { recursive: true });
    restamp(runtime, harness, version);
  }
  const executable = join(versionRoot, platform() === "win32" ? "aidlc.exe" : "aidlc");
  writeFileSync(executable, "native fixture\n");
  writeFileSync(join(root, "share", "aidlc", "active-executable"), `${executable}\n`);
}

// The copy runtime's files for one harness, as a person copies them in.
function copyRuntime(harness: Harness, version = AIDLC_VERSION): string {
  const source = join(REPO_ROOT, "dist", harness);
  const omitted = copyChannelOmits(projectionFiles(source).descriptor);
  const copy = join(temp(`aidlc-t-copy-keeps-${harness}-runtime-`), harness);
  for (const rel of walkFiles(source)) {
    if (omitted.has(rel.replaceAll("\\", "/"))) continue;
    mkdirSync(dirname(join(copy, rel)), { recursive: true });
    cpSync(join(source, rel), join(copy, rel));
  }
  if (version !== AIDLC_VERSION) restamp(copy, harness, version);
  return copy;
}

function run(
  project: string,
  harness: Harness,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number; out: string } {
  const result = spawnSync(BUN, [join(HARNESS_DIR[harness], "tools", "aidlc.ts"), "config", ...args], {
    cwd: project,
    env,
    encoding: "utf-8",
    input: "",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// A project the person copied the runtime into and set up with its own tool,
// as the Copy Channel section's last line does.
function copiedProject(env: NodeJS.ProcessEnv, trees: { harness: Harness; version?: string }[]): string {
  const project = temp("aidlc-t-copy-keeps-project-");
  mkdirSync(join(project, ".git"));
  for (const { harness, version } of trees) {
    const copy = copyRuntime(harness, version);
    cpSync(copy, project, { recursive: true });
    const setup = run(project, harness, ["--from", copy, "--harness", typedHarnessName(harness), "--mcp", "none", "--yes"], env);
    expect(setup.status, setup.out).toBe(0);
    expect(stampOf(project, harness)).toBe(version ?? AIDLC_VERSION);
  }
  return project;
}

function treeFiles(project: string): string[] {
  return walkFiles(join(project, ".claude")).sort();
}

describe("a copied project's own config with a native aidlc on the machine", () => {
  for (const [label, nativeVersion] of [
    ["an older native release", "2.8.0"],
    ["a newer native release", "2.99.0"],
    ["the same release natively", AIDLC_VERSION],
  ] as const) {
    test(`${label}: the project keeps its release, its files and its hooks, and is offered its own release`, () => {
      const { root, env } = machine();
      const project = copiedProject(env, [{ harness: "claude" }]);
      installNative(root, nativeVersion, ["claude"]);
      const files = treeFiles(project);
      const settings = readFileSync(join(project, ".claude", "settings.json"), "utf-8");

      const refresh = run(project, "claude", ["--force"], env);
      expect(refresh.status, refresh.out).toBe(4);
      expect(refresh.out).toContain(`Refreshing .claude needs the ${AIDLC_VERSION} release files.`);
      expect(refresh.out).toContain(withCopyLaunchOptions("bun .claude/tools/aidlc.ts config --force --download"));
      expect(refresh.out).not.toContain(nativeVersion === AIDLC_VERSION ? "configured" : nativeVersion);
      expect(stampOf(project, "claude")).toBe(AIDLC_VERSION);
      expect(treeFiles(project)).toEqual(files);
      const after = readFileSync(join(project, ".claude", "settings.json"), "utf-8");
      expect(after).toBe(settings);
      expect(after).not.toContain('"aidlc engine hook');
    });
  }

  test("a runtime root named in AIDLC_RUNTIME_ROOT is still the source it names", () => {
    const { env } = machine({ AIDLC_RUNTIME_ROOT: join(REPO_ROOT, "dist") });
    const project = copiedProject(env, [{ harness: "claude" }]);
    const refresh = run(project, "claude", ["--force"], env);
    expect(refresh.status, refresh.out).toBe(0);
    expect(stampOf(project, "claude")).toBe(AIDLC_VERSION);
    expect(readFileSync(join(project, ".claude", "settings.json"), "utf-8")).not.toContain('"aidlc engine hook');
  });

  // #1406's line for a tree left on another release names a command that does
  // what it says: the plain one would keep the tree at its own release, so the
  // line names the copy runtime file of the release just written.
  test("a tree left on another release is told to take the copy runtime file, not the native install", () => {
    const { root, env } = machine();
    const project = copiedProject(env, [{ harness: "claude" }, { harness: "kiro", version: "2.9.0" }]);
    installNative(root, AIDLC_VERSION, ["claude", "kiro"]);
    const refreshed = run(project, "claude", ["--harness", "claude", "--from", copyRuntime("claude"), "--yes"], env);
    expect(refreshed.status, refreshed.out).toBe(0);
    expect(refreshed.out).toContain(`Kiro CLI (.kiro) is still on 2.9.0. To bring it to ${AIDLC_VERSION}: get `);
    const config = withCopyLaunchOptions("bun .claude/tools/aidlc.ts config --harness kiro-v2");
    expect(refreshed.out).toContain(`then run \`${config} --from <that file>\`.`);
    expect(refreshed.out).not.toContain(`\`${config}\`.`);
  });
});

// --- The team's rule files on a copy ---------------------------------------

const TEAM_RULE = "- TEAMRULE-7: name every test after the behaviour it checks.";
const PROJECT_RULE = "- PROJECTRULE-9: dates are always shown as YYYY-MM-DD.";
const MEMORY = join("aidlc", "spaces", "default", "memory");
const TEAM_FILE = "aidlc/spaces/default/memory/team.md";
const PROJECT_FILE = "aidlc/spaces/default/memory/project.md";
// The command the offer of a missing rules file names to carry on after a yes.
const CARRY_ON = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts next");
const FAKE_GH = join(REPO_ROOT, "tests", "fixtures", "bin", platform() === "win32" ? "gh.cmd" : "gh");

// A machine of its own with a git identity of its own.
function gitMachine(): NodeJS.ProcessEnv {
  const { root, env } = machine();
  const gitconfig = join(root, "gitconfig");
  writeFileSync(gitconfig, "[user]\n\tname = Rules Person\n\temail = rules.person@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n");
  return { ...env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", AIDLC_GH_BIN: FAKE_GH };
}

function git(project: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", args, { cwd: project, env, encoding: "utf-8" });
  expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout;
}

// A git project with one commit, the copy runtime copied in, set up with the
// copy's own tool as the Copy Channel section's last line does.
function freshCopy(harness: Harness, env: NodeJS.ProcessEnv): string {
  const project = temp("aidlc-t-copy-rules-project-");
  writeFileSync(join(project, "README.md"), "# units\n");
  git(project, ["init", "-q"], env);
  git(project, ["add", "-A"], env);
  git(project, ["commit", "-q", "-m", "start"], env);
  const copy = copyRuntime(harness);
  cpSync(copy, project, { recursive: true });
  const setup = run(project, harness, ["--from", copy, "--harness", typedHarnessName(harness), "--mcp", "none", "--yes"], env);
  expect(setup.status, setup.out).toBe(0);
  return project;
}

function engine(project: string, harness: Harness, args: string[], env: NodeJS.ProcessEnv, input = ""): { status: number; stdout: string; out: string } {
  const result = spawnSync(BUN, [join(HARNESS_DIR[harness], "tools", "aidlc.ts"), "engine", ...args], {
    cwd: project,
    env,
    encoding: "utf-8",
    input,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// Each stage's rule files, by slug, as a stage graph names them.
function rulesBySlug(graphPath: string): Record<string, string[]> {
  const graph = JSON.parse(readFileSync(graphPath, "utf-8")) as Array<{ slug: string; rules_in_context?: Array<{ path: string }> }>;
  return Object.fromEntries(graph.map((stage) => [stage.slug, (stage.rules_in_context ?? []).map((rule) => rule.path)]));
}

const graphOf = (root: string, harness: Harness): string => join(root, HARNESS_DIR[harness], "tools", "data", "stage-graph.json");

// The project's graph names, for every stage the release graph has, the rule
// files the release graph names there.
function expectReleaseRules(project: string, harness: Harness): void {
  const release = rulesBySlug(graphOf(join(REPO_ROOT, "dist", harness), harness));
  const own = rulesBySlug(graphOf(project, harness));
  expect(Object.values(release).flat().filter((path) => path.endsWith("/team.md")).length).toBeGreaterThan(0);
  for (const [slug, rules] of Object.entries(release)) expect(own[slug], slug).toEqual(rules);
}

// The first piece of work, then the team's own rules, committed.
function startWorkWithRules(project: string, harness: Harness, env: NodeJS.ProcessEnv): void {
  const created = engine(project, harness, ["intent", "create", "--scope", "mvp"], env);
  expect(created.status, created.out).toBe(0);
  appendFileSync(join(project, MEMORY, "team.md"), `\n${TEAM_RULE}\n`);
  appendFileSync(join(project, MEMORY, "project.md"), `\n${PROJECT_RULE}\n`);
  git(project, ["add", "-A"], env);
  git(project, ["commit", "-q", "-m", "work and rules"], env);
}

// A server in this process cannot answer a child that blocks it, so the
// download runs asynchronously.
async function refreshByDownload(project: string, harness: Harness, env: NodeJS.ProcessEnv, extra: string[]): Promise<void> {
  const child = Bun.spawn([BUN, join(HARNESS_DIR[harness], "tools", "aidlc.ts"), "config", "--harness", typedHarnessName(harness), "--download", ...extra], {
    cwd: project,
    env: { ...env, AIDLC_RELEASE_BASE_URL: servedRelease().baseUrl },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(status, `${stdout}${stderr}`).toBe(0);
  expect(`${stdout}${stderr}`).toContain("Downloaded ");
}

let served: { baseUrl: string; stop(): void } | null = null;
function servedRelease(): { baseUrl: string } {
  if (served) return served;
  const root = join(temp("aidlc-t-copy-rules-release-"), "release");
  writeReleaseFixture({ root, repoRoot: REPO_ROOT, version: AIDLC_VERSION, distributions: ["claude", "codex"] });
  served = serveReleaseFixture(root);
  return served;
}
afterAll(() => served?.stop());

const CHAT_A = "11111111-1111-4111-8111-111111111111";
const CHAT_B = "22222222-2222-4222-8222-222222222222";

function chatEnv(env: NodeJS.ProcessEnv, project: string, chat: string): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_SESSION_ID: chat, CLAUDECODE: "1" };
}

// A Claude Code chat starting in the project, as its SessionStart hook runs.
function startChat(project: string, env: NodeJS.ProcessEnv, chat: string): void {
  const payload = JSON.stringify({ session_id: chat, hook_event_name: "SessionStart", source: "startup", cwd: project });
  const started = engine(project, "claude", ["hook", "session-start"], chatEnv(env, project, chat), payload);
  expect(started.status, started.out).toBe(0);
}

// The person's own message in that chat, as its UserPromptSubmit hook records it.
function personSays(project: string, env: NodeJS.ProcessEnv, chat: string, prompt: string): void {
  const payload = JSON.stringify({ session_id: chat, hook_event_name: "UserPromptSubmit", prompt, cwd: project });
  const recorded = engine(project, "claude", ["hook", "record-human-turn"], chatEnv(env, project, chat), payload);
  expect(recorded.status, recorded.out).toBe(0);
}

// The step the engine hands the agent, each load-steering part followed to the
// run-stage, and the rule text that came with it.
function stepWithRules(project: string, env: NodeJS.ProcessEnv, chat: string, args: string[]): { kind: string; stage?: string; text: string; out: string } {
  let text = "";
  let result = engine(project, "claude", ["orchestrate", ...args], chatEnv(env, project, chat));
  for (let hops = 0; hops < 20; hops++) {
    expect(result.status, result.out).toBe(0);
    const step = JSON.parse(result.stdout.trim()) as { kind: string; stage?: string; receipt?: string; rules_content?: Array<{ text: string }> };
    text += (step.rules_content ?? []).map((rule) => rule.text).join("\n");
    if (step.kind !== "load-steering") return { kind: step.kind, stage: step.stage, text, out: result.out };
    result = engine(project, "claude", ["orchestrate", "continue", step.receipt ?? ""], chatEnv(env, project, chat));
  }
  throw new Error(`no run-stage after 20 parts: ${result.out}`);
}

// The step in chat A where a rules file is missing: an offer the agent puts to the person.
function offerStep(project: string, env: NodeJS.ProcessEnv): { kind: string; message?: string } {
  const result = engine(project, "claude", ["orchestrate", "next"], chatEnv(env, project, CHAT_A));
  expect(result.status, result.out).toBe(0);
  const step = JSON.parse(result.stdout.trim()) as { kind: string; message?: string };
  expect(step.kind, result.out).toBe("print");
  return step;
}

describe("a copied project's stages are handed the team's rule files", () => {
  for (const harness of ["claude", "codex"] as const) {
    test(`${typedHarnessName(harness)}, set up as the guide says: every stage names team.md and project.md, and the graph reads as current`, () => {
      const env = gitMachine();
      const project = freshCopy(harness, env);
      expect(existsSync(join(project, MEMORY, "team.md"))).toBe(false);
      expectReleaseRules(project, harness);
      const check = engine(project, harness, ["graph", "compile", "--check"], env);
      expect(check.status, check.out).toBe(0);
    });
  }

  test("a stage asked for on its own before any work starts, and is handed no rule from the team's files yet", () => {
    const env = gitMachine();
    const project = freshCopy("claude", env);
    startChat(project, env, CHAT_A);
    personSays(project, env, CHAT_A, "/aidlc-requirements-analysis");
    const step = stepWithRules(project, env, CHAT_A, ["next", "--stage", "requirements-analysis", "--single"]);
    expect(step.kind, step.out).not.toBe("error");
    expect(step.stage, step.out).toBe("requirements-analysis");
    expect(step.text).not.toContain("# Team-Level Rules");
    expect(step.text).not.toContain("# Project-Level Rules");
    expect(existsSync(join(project, MEMORY, "team.md"))).toBe(false);
  });

  test("after the first piece of work, a deleted team.md stops the stage and is offered back from the last commit; a yes carries the stage on with the team's rules", () => {
    const env = gitMachine();
    const project = freshCopy("claude", env);
    startWorkWithRules(project, "claude", env);
    rmSync(join(project, MEMORY, "team.md"));
    startChat(project, env, CHAT_A);
    const step = offerStep(project, env);
    expect(step.message).toBe(
      "Run nothing. Tell the person in one line: \"AI-DLC can't go on with Intent Capture & Framing: " +
        `${TEAM_FILE} is missing. Want me to bring it back from your last commit?" If they say yes and the file is ` +
        `still missing, run \`git checkout HEAD -- ${TEAM_FILE}\`; once the file is back, run \`${CARRY_ON}\` and ` +
        "follow what it returns.",
    );
    personSays(project, env, CHAT_A, "yes please");
    git(project, ["checkout", "HEAD", "--", TEAM_FILE], env);
    const carried = stepWithRules(project, env, CHAT_A, ["next"]);
    expect(carried.kind, carried.out).toBe("run-stage");
    expect(carried.text).toContain(TEAM_RULE);
  });

  test("a no to the offer leaves the project as it was, and the stage does not run", () => {
    const env = gitMachine();
    const project = freshCopy("claude", env);
    startWorkWithRules(project, "claude", env);
    rmSync(join(project, MEMORY, "team.md"));
    startChat(project, env, CHAT_A);
    const memory = () => git(project, ["status", "--porcelain", "--", MEMORY], env);
    const before = memory();
    const offered = offerStep(project, env);
    personSays(project, env, CHAT_A, "no, leave it");
    expect(memory()).toBe(before);
    expect(offerStep(project, env).message).toBe(offered.message);
    expect(existsSync(join(project, MEMORY, "team.md"))).toBe(false);
  });

  test("a project.md never committed is offered from AI-DLC's starting copy; the copy carries the stage on", () => {
    const env = gitMachine();
    const project = freshCopy("claude", env);
    const created = engine(project, "claude", ["intent", "create", "--scope", "mvp"], env);
    expect(created.status, created.out).toBe(0);
    appendFileSync(join(project, MEMORY, "team.md"), `\n${TEAM_RULE}\n`);
    git(project, ["add", "-A"], env);
    git(project, ["rm", "-q", "--cached", PROJECT_FILE], env);
    git(project, ["commit", "-q", "-m", "work and the team's rules"], env);
    rmSync(join(project, PROJECT_FILE));
    startChat(project, env, CHAT_A);
    const seed = ".claude/tools/data/memory-seed/project.md";
    expect(offerStep(project, env).message).toBe(
      "Run nothing. Tell the person in one line: \"AI-DLC can't go on with Intent Capture & Framing: " +
        `${PROJECT_FILE} is missing, and git has no copy of it. Want me to put AI-DLC's starting copy there? It has ` +
        "none of your team's own rules in it.\" If they say yes and the file is still missing, copy " +
        `\`${seed}\` to \`${PROJECT_FILE}\`; once the file is back, run \`${CARRY_ON}\` and follow what it returns.`,
    );
    personSays(project, env, CHAT_A, "yes");
    cpSync(join(project, seed), join(project, PROJECT_FILE));
    const carried = stepWithRules(project, env, CHAT_A, ["next"]);
    expect(carried.kind, carried.out).toBe("run-stage");
    expect(carried.text).toContain(TEAM_RULE);
  });

  // A work record and neither file: the state an earlier release's move of a
  // flat aidlc-docs/ project leaves, since that move never delivered them.
  test("a copy whose work began without team.md and project.md carries on after a refresh, and its next piece of work brings both to every stage", () => {
    const env = gitMachine();
    const project = freshCopy("claude", env);
    const created = engine(project, "claude", ["intent", "create", "--scope", "mvp"], env);
    expect(created.status, created.out).toBe(0);
    rmSync(join(project, MEMORY, "team.md"));
    rmSync(join(project, MEMORY, "project.md"));
    git(project, ["add", "-A"], env);
    git(project, ["commit", "-q", "-m", "work without the team files"], env);
    const refreshed = run(project, "claude", ["--from", copyRuntime("claude"), "--harness", typedHarnessName("claude"), "--mcp", "none", "--yes"], env);
    expect(refreshed.status, refreshed.out).toBe(0);
    startChat(project, env, CHAT_A);
    const step = stepWithRules(project, env, CHAT_A, ["next"]);
    expect(step.kind, step.out).toBe("run-stage");
    const next = engine(project, "claude", ["intent", "create", "--scope", "mvp"], env);
    expect(next.status, next.out).toBe(0);
    expectReleaseRules(project, "claude");
  });

  for (const [harness, extra] of [["claude", []], ["claude", ["--yes"]], ["codex", []]] as const) {
    test(`${typedHarnessName(harness)}, refreshed with --download${extra.length ? " --yes" : ""}: every stage still names team.md and project.md, and git sees no change to the graph`, async () => {
      const env = gitMachine();
      const project = freshCopy(harness, env);
      startWorkWithRules(project, harness, env);
      expectReleaseRules(project, harness);
      await refreshByDownload(project, harness, env, [...extra]);
      expectReleaseRules(project, harness);
      expect(git(project, ["status", "--porcelain", "--", join(HARNESS_DIR[harness], "tools", "data", "stage-graph.json")], env)).toBe("");
    });
  }

  test("after a refresh, a chat left open, a new chat and a helper are each handed both rules", async () => {
    const env = gitMachine();
    const project = freshCopy("claude", env);
    startWorkWithRules(project, "claude", env);
    startChat(project, env, CHAT_A);
    await refreshByDownload(project, "claude", env, ["--yes"]);
    for (const chat of [CHAT_A, CHAT_B]) {
      if (chat === CHAT_B) startChat(project, env, CHAT_B);
      const step = stepWithRules(project, env, chat, ["next"]);
      expect(step.kind, step.out).toBe("run-stage");
      expect(step.text, chat).toContain(TEAM_RULE);
      expect(step.text, chat).toContain(PROJECT_RULE);
    }
    // What the stage-rules hook builds for the helper the stage starts.
    const driver = join(temp("aidlc-t-copy-rules-helper-"), "dispatch.ts");
    writeFileSync(driver, [
      `import { augmentDispatchRules } from ${JSON.stringify(join(project, ".claude", "hooks", "aidlc-deliver-stage-rules.ts"))};`,
      `const input = { subagent_type: "aidlc-product-agent", prompt: "Run .claude/aidlc-common/stages/ideation/intent-capture.md." };`,
      "console.log(JSON.stringify(augmentDispatchRules(\"task\", input, process.argv[2])));",
    ].join("\n"));
    const helper = spawnSync(BUN, [driver, project], { cwd: project, env, encoding: "utf-8" });
    expect(helper.status, helper.stderr).toBe(0);
    const prompt = String((JSON.parse(helper.stdout.trim()) as { updatedInput?: { prompt?: string } }).updatedInput?.prompt ?? "");
    expect(prompt).toContain(TEAM_RULE);
    expect(prompt).toContain(PROJECT_RULE);
  });

  test("native: the refresh names team.md and project.md for every stage, as before", () => {
    const env = gitMachine();
    const project = temp("aidlc-t-copy-rules-native-");
    git(project, ["init", "-q"], env);
    const release = join(REPO_ROOT, "dist-release");
    cpSync(join(release, "claude"), project, { recursive: true });
    const nativeEnv = { ...env, AIDLC_RUNTIME_ROOT: release };
    for (const args of [["--harness", "claude", "--mcp", "none", "--yes"], ["--harness", "claude", "--yes"]]) {
      const configured = run(project, "claude", args, nativeEnv);
      expect(configured.status, configured.out).toBe(0);
      expectReleaseRules(project, "claude");
    }
  });
});
