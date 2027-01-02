// covers: subcommand:aidlc-source-list:leave-out, subcommand:aidlc-source-list:keep, function:sourceFingerprintRegistry
//
// A person says that a folder is not their code, or that they want it checked
// again. AI-DLC then writes that into .aidlc-source-paths.json itself: nobody
// types a command or edits the file by hand. The agent hands over the folder
// and the message they said it in; the command reads no words.
//
// These pin what stands in the file afterwards, byte for byte, what is never
// touched, and the one line the person reads each time. The file, its place and
// its form are those the source walk reads: every case that writes
// also asks the walk what it now leaves out.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditBlockField, readAuditShardEvents, workspaceSourceState } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { buildOfferOver, buildSourceOffer } from "../../dist/claude/.claude/tools/aidlc-source-offer.ts";
import { AIDLC_SRC, cleanupTestProject, createTestProject, FIXTURES_DIR, resetAidlcEnv, seededStateFile } from "../harness/fixtures.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();

const LIST = ".aidlc-source-paths.json";
const WINDOWS = process.platform === "win32";
const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
});

function put(root: string, path: string, body: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
/** A project with work under way, one file of the person's own and a folder of data. */
function project(files: Readonly<Record<string, string>> = {}): string {
  const root = createTestProject();
  created.push(root);
  cpSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), seededStateFile(root));
  const all = { "src/main.ts": "export const main = 1;\n", "data/cache/a.bin": "a\n", "data/cache/b.bin": "b\n", "data/notes.md": "theirs\n", ...files };
  for (const [path, body] of Object.entries(all)) put(root, path, body);
  return root;
}
const env = (root: string): NodeJS.ProcessEnv => ({
  ...testGuardEnvironment(process.env, "production"), AIDLC_UNATTENDED: "0", AIDLC_PROJECT_DIR: root, CLAUDE_PROJECT_DIR: root,
});
interface Said { code: number; text: string }
function engine(root: string, args: string[], input?: unknown): Said {
  const run = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: root, encoding: "utf-8", env: env(root),
    ...(input === undefined ? {} : { input: JSON.stringify(input) }),
  });
  return { code: run.status ?? -1, text: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}
/** The person writes this in the chat; the id of the message AI-DLC kept. */
function says(root: string, prompt: string): string {
  const said = engine(root, ["hook", "record-human-turn"], { hook_event_name: "UserPromptSubmit", session_id: "source-list-chat", cwd: root, prompt });
  expect(said.code, said.text).toBe(0);
  const id = auditBlockField(readAuditShardEvents(root).filter((row) => row.event === "HUMAN_TURN").at(-1)?.block ?? "", "Message Id");
  expect(id).not.toBeNull();
  return id as string;
}
const leaveOut = (root: string, path: string): Said =>
  engine(root, ["source", "leave-out", path, "--message", says(root, `${path} is not our code, leave it out`)]);
const keep = (root: string, path: string): Said =>
  engine(root, ["source", "keep", path, "--message", says(root, `check ${path} again`)]);
const list = (root: string): string => readFileSync(join(root, LIST), "utf-8");
/** The files of the project the walk counts, without AI-DLC's own list. */
function counted(root: string): string[] {
  const state = workspaceSourceState(root);
  if (state === null) throw new Error("the source did not bind");
  return [...state.listing.keys()].map((key) => key.slice(key.indexOf("\0") + 1)).filter((path) => path !== LIST).sort();
}

const leftOutLine = (where: string): string => `data/cache is left out from now on: what changes in it is no longer checked or reviewed. ${where} ` +
  "Tell me when you want it checked again.";
/** In a project with no git, where there is no team to get the file by a commit. */
const LEFT_OUT = leftOutLine("I wrote this in .aidlc-source-paths.json.");
/**
 * What the command prints where it asks the person: their line, and apart from it
 * the agent's step on a yes, so that no command stands in what they read.
 */
function asks(said: Said, question: string): string {
  const [line, note, ...more] = said.text.trim().split("\n");
  expect(line).toBe(question);
  expect(line).not.toMatch(/`|source keep|--message/);
  expect(more).toEqual([]);
  const step = JSON.parse(note) as { offer_note: string };
  expect(Object.keys(step)).toEqual(["offer_note"]);
  return step.offer_note;
}
/** The one path the step names, as the agent's shell hands it over. */
const keeps = (step: string): string | undefined => /^On a yes run `.* engine source keep (.+) --message <id>` with the message they said it in, then run next\.$/.exec(step)?.[1];
const LEFT_OUT_IN_GIT = leftOutLine("I wrote this in .aidlc-source-paths.json, which your team gets when you commit it.");
const CHECKED = "data/cache is checked again from now on. I took it out of .aidlc-source-paths.json.";

describe("a folder the person leaves out", () => {
  // Both lists stand in it: a release before 2.11.1 cannot use the file without `paths`.
  test("1. no list yet: it is made, with that one entry, and the walk leaves the folder out", () => {
    const root = project();
    expect(counted(root)).toEqual(["data/cache/a.bin", "data/cache/b.bin", "data/notes.md", "src/main.ts"]);
    const said = leaveOut(root, "data/cache");
    expect(said.code, said.text).toBe(0);
    expect(said.text.trim()).toBe(LEFT_OUT);
    expect(list(root)).toBe('{\n  "version": 1,\n  "paths": [],\n  "exclude": [\n    "data/cache"\n  ]\n}\n');
    expect(counted(root)).toEqual(["data/notes.md", "src/main.ts"]);
  });

  test.each([
    ["one line, no line end at its end", '{"paths":["gen/client.ts"],"version":1,"note":"ours","exclude":["old"]}',
      '{"paths":["gen/client.ts"],"version":1,"note":"ours","exclude":["old","data/cache"]}'],
    ["one line with spaces", '{ "version": 1, "exclude": ["old"] }\n', null],
    ["tabs and Windows line ends", '{\r\n\t"version": 1,\r\n\t"exclude": [\r\n\t\t"old"\r\n\t],\r\n\t"paths": [\r\n\t\t"gen/client.ts"\r\n\t]\r\n}\r\n',
      '{\r\n\t"version": 1,\r\n\t"exclude": [\r\n\t\t"old",\r\n\t\t"data/cache"\r\n\t],\r\n\t"paths": [\r\n\t\t"gen/client.ts"\r\n\t]\r\n}\r\n'],
    ["four spaces, no exclude list yet", '{\n    "version": 1,\n    "paths": [\n        "gen/client.ts"\n    ]\n}\n',
      '{\n    "version": 1,\n    "paths": [\n        "gen/client.ts"\n    ],\n    "exclude": [\n        "data/cache"\n    ]\n}\n'],
  ])("2. the team's own list, %s: everything in it stays, the entry comes last", (_name, before, after) => {
    const root = project({ [LIST]: before });
    const said = leaveOut(root, "data/cache");
    expect(said.code, said.text).toBe(0);
    if (after !== null) expect(list(root)).toBe(after);
    const was = JSON.parse(before) as Record<string, unknown>;
    expect(JSON.parse(list(root))).toEqual({ ...was, exclude: [...(was.exclude as string[] ?? []), "data/cache"] });
    expect(Object.keys(JSON.parse(list(root))).slice(0, Object.keys(was).length)).toEqual(Object.keys(was));
    expect(counted(root)).not.toContain("data/cache/a.bin");
  });

  // Beside lists written by hand in other ways: the entry comes, and goes again without a trace.
  test.each([
    ["an empty exclude list", '{\n  "exclude": [],\n  "version": 1\n}\n', '{\n  "exclude": [\n    "data/cache"\n  ],\n  "version": 1\n}\n', null],
    ["an exclude that says nothing", '{"version":1,"exclude":null}', '{"version":1,"exclude":["data/cache"]}', '{"version":1,"exclude":[]}'],
    ["entries side by side", '{\n  "version": 1,\n  "exclude": ["old", "a, \\"b\\" ]"]\n}\n', '{\n  "version": 1,\n  "exclude": ["old", "a, \\"b\\" ]", "data/cache"]\n}\n', null],
    ["notes of theirs that hold the same word", '{"note":{"exclude":["x"],"why":"}]"},"version":1,"exclude":["old"]}',
      '{"note":{"exclude":["x"],"why":"}]"},"version":1,"exclude":["old","data/cache"]}', null],
  ])("2a. the team's own list with %s", (_name, before, after, back) => {
    const root = project({ [LIST]: before });
    expect(leaveOut(root, "data/cache").text.trim()).toBe(LEFT_OUT);
    expect(list(root)).toBe(after);
    expect(counted(root)).not.toContain("data/cache/a.bin");
    expect(keep(root, "data/cache").text.trim()).toBe(CHECKED);
    if (back !== null || !before.includes("[]")) expect(list(root)).toBe(back ?? before);
    expect(JSON.parse(list(root)).exclude).toEqual(JSON.parse(before).exclude ?? []);
  });

  test("2b. however they or the agent spell it, the entry is the folder's own path", () => {
    for (const spelled of ["./data/cache/", "data/cache/", ...(WINDOWS ? ["data\\cache", "DATA\\Cache"] : [])]) {
      const root = project();
      expect(leaveOut(root, spelled).text.trim()).toBe(LEFT_OUT);
      expect(JSON.parse(list(root)).exclude).toEqual(["data/cache"]);
    }
    const whole = project();
    expect(leaveOut(whole, join(whole, "data", "cache")).text.trim()).toBe(LEFT_OUT);
    expect(JSON.parse(list(whole)).exclude).toEqual(["data/cache"]);
  });

  test("2c. a name with a space, and one file alone", () => {
    const root = project({ "old scans/1.txt": "one\n" });
    expect(leaveOut(root, "old scans").text).toContain("old scans is left out from now on: what changes in it");
    expect(leaveOut(root, "data/notes.md").text).toContain("data/notes.md is left out from now on: what changes in it");
    expect(JSON.parse(list(root)).exclude).toEqual(["old scans", "data/notes.md"]);
    expect(counted(root)).toEqual(["data/cache/a.bin", "data/cache/b.bin", "src/main.ts"]);
  });

  // The person named one folder of two words, or three in one breath: the command never takes a part of it.
  test.each(["leave-out", "keep"])("2d. more than one word of a path handed to %s: refused to the agent with the one step, and nothing is written", (verb) => {
    const root = project({ "old/a.bin": "a\n", "old scans/b.bin": "b\n", ...(verb === "keep" ? { [LIST]: '{"version":1,"exclude":["old"]}' } : {}) });
    const before = counted(root);
    const said = engine(root, ["source", verb, "old", "scans", "--message", says(root, "old scans is not our code")]);
    expect(said.code, said.text).toBe(1);
    expect(said.text.trim()).toBe(`source ${verb} takes one path, in quotes where it holds a space, and more than one word was handed over; nothing was ` +
      "written. Run it again with the path in quotes, or once for each path they named.");
    expect(counted(root)).toEqual(before);
    expect(existsSync(join(root, LIST))).toBe(verb === "keep");
  });

  test("3. something in it the team registered stays checked, and the line says so", () => {
    const root = project({ [LIST]: '{"version":1,"paths":["data/cache/a.bin"]}\n' });
    const said = leaveOut(root, "data/cache");
    expect(said.text.trim()).toBe(`${LEFT_OUT} data/cache/a.bin in it stays checked, because the paths list of that file names it.`);
    expect(counted(root)).toEqual(["data/cache/a.bin", "data/notes.md", "src/main.ts"]);
    expect(JSON.parse(list(root)).paths).toEqual(["data/cache/a.bin"]);
  });

  test.each(["data/cache", "data"])("3b. the team registered %s itself: it stays checked, they hear what would change it, and nothing is written", (registered) => {
    const body = `{"version":1,"paths":["${registered}"]}\n`;
    const root = project({ [LIST]: body });
    const said = leaveOut(root, "data/cache");
    expect(said.code, said.text).toBe(0);
    expect(said.text.trim()).toBe(`data/cache stays checked: the paths list in .aidlc-source-paths.json names ${registered} as code to check. ` +
      "It can be left out once that entry is taken out of the list.");
    expect(list(root)).toBe(body);
    expect(counted(root)).toContain("data/cache/a.bin");
  });

  test("4. it is left out already, by itself or by a wider entry: one line, and the file is not written", () => {
    for (const entry of ["data/cache", "data"]) {
      const body = `{"version":1,"exclude":["${entry}"]}`;
      const root = project({ [LIST]: body });
      const said = leaveOut(root, "data/cache");
      expect(said.code, said.text).toBe(0);
      expect(said.text.trim()).toBe("data/cache is already left out.");
      expect(list(root)).toBe(body);
    }
  });

  test("5. two chats at once, a folder each: both entries are in the list", async () => {
    const root = project({ "docs/scans/1.txt": "one\n" });
    const ids = [says(root, "leave data/cache out"), says(root, "and docs/scans too")];
    const both = await Promise.all(["data/cache", "docs/scans"].map((path, at) => new Promise<number | null>((done) => {
      spawn(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "source", "leave-out", path, "--message", ids[at]],
        { cwd: root, env: env(root), stdio: "ignore" }).on("close", done);
    })));
    expect(both).toEqual([0, 0]);
    expect([...JSON.parse(list(root)).exclude].sort()).toEqual(["data/cache", "docs/scans"]);
  });

  test.each([["tracks it", ""], ["is told to ignore it", `${LIST}\n`]])("6. git %s: the list is there, nothing is staged or committed, and the line says who gets it", (_name, ignored) => {
    const root = project();
    const git = (...args: string[]): string => {
      const run = spawnSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { encoding: "utf-8" });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.trim();
    };
    git("init", "-q");
    put(root, ".gitignore", `aidlc/\n${ignored}`);
    git("add", "-A");
    git("commit", "-qm", "theirs");
    const head = git("rev-parse", "HEAD");
    const line = leaveOut(root, "data/cache");
    expect(line.code, line.text).toBe(0);
    expect(line.text.trim()).toBe(ignored === "" ? LEFT_OUT_IN_GIT : LEFT_OUT);
    expect(git("status", "--porcelain")).toBe(ignored === "" ? `?? ${LIST}` : "");
    expect(git("rev-parse", "HEAD")).toBe(head);
  });

  test.skipIf(WINDOWS)("7. the list keeps its file permissions", () => {
    const root = project({ [LIST]: '{"version":1,"exclude":["old"]}\n' });
    chmodSync(join(root, LIST), 0o640);
    expect(leaveOut(root, "data/cache").code).toBe(0);
    expect(statSync(join(root, LIST)).mode & 0o777).toBe(0o640);
  });

  test("8. a folder of a repository recorded with the work goes into that repository's own list", () => {
    const root = project({ "api/main.ts": "export const api = 1;\n", "api/data/big.bin": "b\n", "web/data/big.bin": "b\n" });
    const registry = join(root, "aidlc", "spaces", "default", "intents", "intents.json");
    const entries = JSON.parse(readFileSync(registry, "utf-8"));
    entries[0].repos = ["api", "web"];
    writeFileSync(registry, JSON.stringify(entries));
    const said = leaveOut(root, "api/data");
    expect(said.code, said.text).toBe(0);
    expect(said.text).toContain("api/data is left out from now on");
    expect(said.text).toContain("I wrote this in api/.aidlc-source-paths.json.");
    expect(JSON.parse(readFileSync(join(root, "api", LIST), "utf-8")).exclude).toEqual(["data"]);
    expect(existsSync(join(root, LIST))).toBe(false);
    expect(existsSync(join(root, "web", LIST))).toBe(false);
    expect(keep(root, "api/data").text.trim()).toBe("api/data is checked again from now on. I took it out of api/.aidlc-source-paths.json.");
  });

  /** The offer about a whole repo or checkout, then what the agent runs on a yes, as the line gives it. */
  function takenOutOnAYes(root: string, said: Said, shown: string, verb: string): void {
    expect(said.code, said.text).toBe(1);
    const step = asks(said, `I can't leave out the whole of ${shown}. If ${shown} is not part of this work, tell me and I'll take it out of the work.`);
    const command = /^On a yes run `.* engine intent (\S+) (.+)`, then run next\.$/.exec(step);
    expect(command?.slice(1), said.text).toEqual([verb, shown]);
    const taken = engine(root, ["intent", verb, shown, "--project-dir", root]);
    expect(taken.code, taken.text).toBe(0);
  }

  test("8a. a whole repository: not left out, and taken out of the work on a yes; the only one of the work has no such offer", () => {
    const root = project({ "api/main.ts": "export const api = 1;\n", "web/main.ts": "export const web = 1;\n" });
    const registry = join(root, "aidlc", "spaces", "default", "intents", "intents.json");
    const entries = JSON.parse(readFileSync(registry, "utf-8"));
    entries[0].repos = ["api", "web"];
    writeFileSync(registry, JSON.stringify(entries));
    const repos = (): string[] => [...new Set([...workspaceSourceState(root)?.listing.keys() ?? []].map((key) => key.slice(0, key.indexOf("\0"))))];
    expect(repos()).toContain("api");
    takenOutOnAYes(root, leaveOut(root, "api"), "api", "remove-repo");
    expect(repos()).not.toContain("api");
    expect(repos()).toContain("web");
    expect(existsSync(join(root, "api", "main.ts"))).toBe(true);
    expect(leaveOut(root, "web").text.trim()).toBe("I can't leave out the whole of web.");
    for (const repo of ["", "api", "web"]) expect(existsSync(join(root, repo, LIST))).toBe(false);
  });

  // As AI-DLC lists the first repository once another is added to its work (workspaceBesideFirstRepo).
  test("8a2. the repository that is the project's own folder, beside another one: by its name it is taken out as any is, and the whole project is not", () => {
    const root = project({ "api/main.ts": "export const api = 1;\n", "repos.json": '{ "repos": [{ "name": "shop", "path": "." }, { "name": "api" }] }\n' });
    const registry = join(root, "aidlc", "spaces", "default", "intents", "intents.json");
    const entries = JSON.parse(readFileSync(registry, "utf-8"));
    entries[0].repos = ["shop", "api"];
    writeFileSync(registry, JSON.stringify(entries));
    const repos = (): string[] => JSON.parse(readFileSync(registry, "utf-8"))[0].repos;
    expect(leaveOut(root, ".").text.trim()).toBe("I can't leave out the whole project.");
    takenOutOnAYes(root, leaveOut(root, "shop"), "shop", "remove-repo");
    expect(repos()).toEqual(["api"]);
    expect(existsSync(join(root, "src", "main.ts"))).toBe(true);
    expect(existsSync(join(root, LIST))).toBe(false);
  });

  test("8b. a folder of a checkout recorded with the work, by the name a line of changed files gives it, goes into that checkout's own list", () => {
    const root = project({ ".gitignore": "aidlc/\n.claude/\n" });
    const git = (...args: string[]): void => {
      const said = spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf-8" });
      expect(said.status, said.stderr).toBe(0);
    };
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "one");
    const checkout = join(root, ".claude", "worktrees", "feature");
    git("worktree", "add", "-q", checkout, "-b", "feature");
    const added = engine(root, ["intent", "add-checkout", ".claude/worktrees/feature", "--project-dir", root]);
    expect(added.code, added.text).toBe(0);
    expect(counted(root)).toContain("feature@checkout/data/cache/a.bin");
    const said = leaveOut(root, "feature@checkout/data/cache");
    expect(said.code, said.text).toBe(0);
    expect(said.text).toContain(" is left out from now on");
    expect(said.text).toContain("I wrote this in .claude/worktrees/feature/.aidlc-source-paths.json");
    expect(JSON.parse(readFileSync(join(checkout, LIST), "utf-8")).exclude).toEqual(["data/cache"]);
    expect(existsSync(join(root, LIST))).toBe(false);
    expect(counted(root)).not.toContain("feature@checkout/data/cache/a.bin");
    // A build's offer that still waits names it as that line does, and is over by that checkout's own list.
    const waits = (path: string): string => buildSourceOffer({ why: `one of them can't be read: ${path}`, path, kind: "path", repair: "" }) as string;
    expect(["feature@checkout/data/cache", "data/cache"].map((path) => buildOfferOver(root)(waits(path)))).toEqual([true, false]);
    expect(counted(root)).toContain("data/cache/a.bin");
    expect(keeps(asks(keep(root, "feature@checkout"), ".claude/worktrees/feature/data/cache is left out. Do you want it checked again?")))
      .toBe(".claude/worktrees/feature/data/cache");
    const asked = keeps(asks(keep(root, "."), ".claude/worktrees/feature/data/cache is left out. Do you want it checked again?")) as string;
    // The path the line names is one the command takes, also where the project was opened through a link.
    const aside = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-")));
    created.push(aside);
    symlinkSync(root, join(aside, "project"), "junction");
    const [path] = asked.split(" is left out");
    expect(keep(join(aside, "project"), path).text.trim()).toBe(".claude/worktrees/feature/data/cache is checked again from now on. I took it out of " +
      ".claude/worktrees/feature/.aidlc-source-paths.json.");
    expect(leaveOut(root, path).code).toBe(0);
    expect(keep(root, path).text).toContain(".claude/worktrees/feature/data/cache is checked again from now on.");
    takenOutOnAYes(root, leaveOut(root, "feature@checkout"), ".claude/worktrees/feature", "remove-checkout");
    expect(counted(root).filter((path) => path.startsWith("feature@checkout/"))).toEqual([]);
    expect(existsSync(join(checkout, "src", "main.ts"))).toBe(true);
  });
});

describe("a folder the person wants checked again", () => {
  test("9. its entry goes, the rest of the list stays, and the walk counts it again", () => {
    const root = project({ [LIST]: '{\n  "version": 1,\n  "exclude": [\n    "old",\n    "data/cache",\n    "older"\n  ],\n  "note": "ours"\n}\n' });
    const said = keep(root, "data/cache");
    expect(said.code, said.text).toBe(0);
    expect(said.text.trim()).toBe(CHECKED);
    expect(list(root)).toBe('{\n  "version": 1,\n  "exclude": [\n    "old",\n    "older"\n  ],\n  "note": "ours"\n}\n');
    expect(counted(root)).toContain("data/cache/a.bin");
  });

  test("9b. the only entry goes and the file stays, one that the walk reads", () => {
    const root = project();
    leaveOut(root, "data/cache");
    expect(keep(root, "data/cache").text.trim()).toBe(CHECKED);
    expect(JSON.parse(list(root))).toEqual({ version: 1, paths: [], exclude: [] });
    expect(counted(root)).toContain("data/cache/a.bin");
  });

  test("9c. an entry someone wrote by hand with a slash at its end is that folder's", () => {
    const root = project({ [LIST]: '{"version":1,"exclude":["./data/cache/"]}\n' });
    expect(keep(root, "data/cache").text.trim()).toBe(CHECKED);
    expect(JSON.parse(list(root)).exclude).toEqual([]);
  });

  test("10. it is checked already, with or without a list: one line, and nothing is written", () => {
    const root = project();
    expect(keep(root, "data/cache").text.trim()).toBe("data/cache is checked already.");
    expect(existsSync(join(root, LIST))).toBe(false);
  });

  const MADE = "Code in it is checked once the paths list in .aidlc-source-paths.json names it.";
  test.each([
    ["web/node_modules", "AI-DLC never checks a tool's own folder such as node_modules."],
    ["web/node_modules/x", "AI-DLC never checks a tool's own folder such as node_modules."],
    ["web/dist", `AI-DLC leaves a build's output out by itself. ${MADE}`],
    ["svc/obj", `AI-DLC leaves a build's output out by itself. ${MADE}`],
    ["php/vendor", `AI-DLC leaves a package manager's folder out by itself. ${MADE}`],
    ["net/packages", `AI-DLC leaves a package manager's folder out by itself. ${MADE}`],
  ])("10b. %s, which AI-DLC leaves out by itself: it is not called checked, nor left out a second time", (folder, why) => {
    const root = project({
      "web/node_modules/x/index.js": "x\n", "web/dist/a.js": "x\n", "svc/Svc.csproj": "<x/>\n", "svc/obj/a.txt": "x\n", "php/composer.json": "{}\n", "php/vendor/a.php": "x\n",
      "net/packages.config": "<x/>\n", "net/packages/A.1.0/a.dll": "x\n",
    });
    expect(counted(root).filter((path) => path.startsWith(`${folder}/`))).toEqual([]);
    expect(keep(root, folder).text.trim()).toBe(`${folder} is not checked: ${why}`);
    expect(leaveOut(root, folder).text.trim()).toBe(`${folder} is already left out.`);
    expect(existsSync(join(root, LIST))).toBe(false);
    // The same with an entry in the list, as the guide once told people to write one: it goes, and the folder is still not called checked.
    put(root, LIST, `{"version":1,"exclude":["${folder}"]}\n`);
    expect(keep(root, ".").text.trim()).toBe("Nothing is left out by the list but what AI-DLC leaves out by itself.");
    expect(keep(root, folder).text.trim()).toBe(`I took ${folder} out of .aidlc-source-paths.json. ${folder} is not checked: ${why}`);
    expect(list(root)).toBe('{"version":1,"exclude":[]}\n');
    expect(counted(root).filter((path) => path.startsWith(`${folder}/`))).toEqual([]);
  });

  test("10d. a folder of those names where it is the person's code: checked, and left out on their word", () => {
    const root = project({ "lib/vendor/a.c": "x\n" });
    expect(keep(root, "lib/vendor").text.trim()).toBe("lib/vendor is checked already.");
    expect(leaveOut(root, "lib/vendor").text).toContain("lib/vendor is left out from now on");
  });

  test("10c. the folder is gone, its entry is not: it goes", () => {
    const root = project({ [LIST]: '{"version":1,"exclude":["data/gone","old"]}\n' });
    expect(keep(root, "data/gone").text.trim()).toBe("data/gone is checked again from now on. I took it out of .aidlc-source-paths.json.");
    expect(list(root)).toBe('{"version":1,"exclude":["old"]}\n');
    expect(keep(root, "data/never").text.trim()).toBe("There is no data/never in this project.");
  });

  test("11. a wider entry leaves it out: the person is asked about the wider folder, and nothing is written", () => {
    const body = '{"version":1,"exclude":["data"]}\n';
    const root = project({ [LIST]: body });
    expect(keeps(asks(keep(root, "data/cache"), "data/cache is left out because the list names data. Do you want all of data checked again?"))).toBe("data");
    expect(list(root)).toBe(body);
  });
});

/** Two repositories recorded with the work, each with a list of its own where one is given. */
function repositories(lists: Readonly<Record<string, unknown>>): string {
  const files = Object.fromEntries(Object.entries(lists).map(([path, body]) => [`${path}${LIST}`, typeof body === "string" ? body : JSON.stringify(body)]));
  const root = project({ "api/main.ts": "export const api = 1;\n", "web/main.ts": "export const web = 1;\n", ...files });
  const registry = join(root, "aidlc", "spaces", "default", "intents", "intents.json");
  const entries = JSON.parse(readFileSync(registry, "utf-8"));
  entries[0].repos = ["api", "web"];
  writeFileSync(registry, JSON.stringify(entries));
  return root;
}

describe("all of a repository, or of the project, is to be checked again", () => {
  const exclude = (...paths: string[]): unknown => ({ version: 1, paths: [], exclude: paths });

  test("15. what its list leaves out is named and asked about, nothing is written, and a yes takes each path the line names", () => {
    const root = repositories({ "api/": exclude("old", "data/cache"), "web/": exclude("dump") });
    const before = readFileSync(join(root, "api", LIST), "utf-8");
    const asked = keep(root, "api");
    expect(asked.code, asked.text).toBe(0);
    const step = asks(asked, "api/data/cache and api/old are left out. Do you want them checked again?");
    expect(step).toMatch(/^On a yes run `.* engine source keep <path> --message <id>` once for each path the question names, in quotes where it holds a space, with the message they said it in, then run next\.$/);
    expect(readFileSync(join(root, "api", LIST), "utf-8")).toBe(before);
    // The command is handed the very words of the line.
    const [cache, old] = asked.text.split(" are left out")[0].split(" and ");
    expect(keep(root, cache).text.trim()).toBe("api/data/cache is checked again from now on. I took it out of api/.aidlc-source-paths.json.");
    expect(keeps(asks(keep(root, "api"), "api/old is left out. Do you want it checked again?"))).toBe("api/old");
    expect(keep(root, old).code).toBe(0);
    expect(keep(root, "api").text.trim()).toBe("Nothing in api is left out by the list.");
  });

  test("15b. nothing in it is left out: no list, an empty one, or an entry its own paths list overrules", () => {
    const root = repositories({ "api/": { version: 1, paths: ["data"], exclude: ["data", "data/cache"] } });
    for (const repo of ["api", "web"]) expect(keep(root, repo).text.trim()).toBe(`Nothing in ${repo} is left out by the list.`);
    writeFileSync(join(root, "web", LIST), JSON.stringify(exclude()));
    expect(keep(root, "web").text.trim()).toBe("Nothing in web is left out by the list.");
    expect(keep(root, ".").text.trim()).toBe("Nothing is left out by the list.");
    expect(existsSync(join(root, LIST))).toBe(false);
  });

  test("15c. the whole project: its own list and that of each repository in it", () => {
    const root = repositories({ "": exclude("notes.bin"), "api/": exclude("data/cache", "old") });
    asks(keep(root, "."), "notes.bin, api/data/cache and api/old are left out. Do you want them checked again?");
    const alone = project({ [LIST]: JSON.stringify(exclude("data/cache")) });
    expect(keeps(asks(keep(alone, "."), "data/cache is left out. Do you want it checked again?"))).toBe("data/cache");
    expect(keep(alone, "data/cache").code).toBe(0);
    expect(keep(alone, ".").text.trim()).toBe("Nothing is left out by the list.");
  });

  test("15d. a list that cannot be used: the line says what is wrong in it, and it stays as it is", () => {
    const root = repositories({ "api/": "{" });
    for (const said of ["api", "."]) {
      const { code, text } = keep(root, said);
      expect(code, text).toBe(1);
      expect(text).toMatch(/^I left api\/\.aidlc-source-paths\.json as it is, because .+\. Once that is put right I can have api checked again\.$/m);
    }
    expect(readFileSync(join(root, "api", LIST), "utf-8")).toBe("{");
    const alone = project({ [LIST]: "{" });
    expect(keep(alone, ".").text).toContain("Once that is put right I can have the whole project checked again.");
  });
});

describe("what is never written", () => {
  test.each([
    ["no JSON", "{ exclude: [data] }", ".aidlc-source-paths.json could not be parsed"],
    ["another version", '{"version":2,"exclude":[]}', ".aidlc-source-paths.json must be {\"version\":1"],
    ["an entry out of the project", '{"version":1,"exclude":["../other"]}', "excluded path \"../other\" must be a relative path inside the project"],
  ])("12. a list AI-DLC cannot use, %s: not a byte of it changes, and the person hears what is wrong", (_name, body, wrong) => {
    const root = project({ [LIST]: body });
    const said = leaveOut(root, "data/cache");
    expect(said.code).not.toBe(0);
    expect(said.text).toContain("I left .aidlc-source-paths.json as it is, because ");
    expect(said.text).toContain(wrong);
    expect(said.text).toContain("Once that is put right I can leave data/cache out.");
    expect(list(root)).toBe(body);
  });

  test("12b. a list that is a link: what it leads to is not written", () => {
    const root = project();
    const aside = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-test-")));
    created.push(aside);
    writeFileSync(join(aside, "shared.json"), '{"version":1}\n');
    try {
      symlinkSync(join(aside, "shared.json"), join(root, LIST), "file");
    } catch (error) {
      // Windows makes a link to a file only with the right to; then there is nothing to hold here.
      if (WINDOWS && (error as NodeJS.ErrnoException).code === "EPERM") return;
      throw error;
    }
    const said = leaveOut(root, "data/cache");
    expect(said.code).not.toBe(0);
    expect(said.text).toContain("must be a regular file");
    expect(readFileSync(join(aside, "shared.json"), "utf-8")).toBe('{"version":1}\n');
  });

  test("13. no message of the person's, or one nobody wrote: refused, and no list is made", () => {
    const root = project();
    for (const args of [[], ["--message", "00000000-0000-7000-8000-000000000000"]]) {
      const said = engine(root, ["source", "leave-out", "data/cache", ...args]);
      expect(said.code).not.toBe(0);
      expect(said.text).not.toContain("Unknown");
      expect(said.text.toLowerCase()).toContain("message");
    }
    expect(existsSync(join(root, LIST))).toBe(false);
  });

  test("14. no such folder, the whole project, AI-DLC's own folders, and a path outside: no list is made", () => {
    const root = project();
    for (const [path, line] of [
      ["data/cach", "There is no data/cach in this project."],
      [".", "I can't leave out the whole project."],
      ["aidlc", "AI-DLC's own folders are never checked as your code, so there is nothing to leave out."],
      [".claude/tools", "AI-DLC's own folders are never checked as your code, so there is nothing to leave out."],
      ["../elsewhere", "../elsewhere is not in this project."],
    ]) {
      if (path.startsWith(".claude")) put(root, ".claude/tools/x.ts", "x\n");
      const said = leaveOut(root, path);
      expect(said.text, path).toContain(line);
      expect(said.code, path).not.toBe(0);
    }
    expect(existsSync(join(root, LIST))).toBe(false);
  });
});
