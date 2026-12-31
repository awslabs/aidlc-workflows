// covers: subcommand:aidlc-swarm:prepare, function:validateCodeGenerationForkApproval, function:gitTreeLeafEntries
//
// A file named like a Windows device (con.ts, aux.c, nul, com1 to com9, lpt1 to lpt9, with or without an
// extension) is an ordinary file on macOS and Linux: there the Units are built at the same time and land with it, as
// with any other name, and so does a space named aux. Git on Windows refuses such a name, so there the person reads
// that, with the file's own name and its path. When the Units cannot be built at the same time for any other reason
// (a folder named for a device on Windows, a name ending in a dot on every platform), the person reads one sentence
// that says so. Both offer to build the Units one after another, never that committed files are not committed; their
// yes switches the build and the plan is not asked again. A change that is not committed reads the not-committed line.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { auditBlockField, boltSlugForUnit, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { readMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { AIDLC_SRC, runOrchestrateNext } from "../harness/fixtures.ts";
import {
  ISOLATED_GIT_ENV, approvePlan, cleanupCheckpointFixtures, fixture, fixtureWithSource, git, prepare,
  reviewRevisedSource, runCheckpointTool, swarm, writeUnitSource, wt,
} from "../harness/swarm-checkpoint.ts";
import {
  NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const WINDOWS = process.platform === "win32";
const ID = ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com"];
const NO_SEPARATE_COPY = "I can't build these Units at the same time, because I couldn't make a separate copy of your code " +
  "for each of them. I can build them one after another instead. Want me to do that?";
const gitOnWindows = (name: string, path: string) =>
  `I can't build these Units at the same time: Git on Windows doesn't allow a file named ${name}, so it can't put ${path} ` +
  "on this computer. I can build them one after another instead. Want me to do that?";
const notCommitted = (file: string) =>
  "I can't build these Units at the same time yet: some changes in your project aren't committed, and each Unit " +
  `starts from your last commit. Not committed: ${file}. Commit them, then tell me to go on.`;

function refusal(result: { code: number | null; out: string; err: string }): string {
  expect(result.code, `${result.out}\n${result.err}`).toBe(1);
  return JSON.parse(result.err.trim().split("\n").pop()!).error;
}

function withFiles(files: Record<string, string>): string {
  return fixtureWithSource((code) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(code, path)), { recursive: true });
      writeFileSync(join(code, path), text);
    }
  });
}

function rawGit(pd: string, args: string[], input?: string): string {
  const r = spawnSync("git", args, {
    cwd: pd, env: ISOLATED_GIT_ENV, encoding: "utf-8", input,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

// `tree` with the blob at `parts`, written with Git's plumbing only.
function treeWith(pd: string, tree: string | null, parts: string[], blob: string): string {
  const entries = tree === null ? [] : rawGit(pd, ["ls-tree", "-z", tree]).split("\0").filter(Boolean);
  const [name, ...rest] = parts;
  const nameOf = (entry: string) => entry.slice(entry.indexOf("\t") + 1);
  const existing = entries.find((entry) => nameOf(entry) === name);
  const entry = rest.length === 0
    ? `100644 blob ${blob}\t${name}`
    : `040000 tree ${treeWith(pd, existing ? existing.split(/\s/)[2] : null, rest, blob)}\t${name}`;
  return rawGit(pd, ["mktree", "-z"], [...entries.filter((e) => nameOf(e) !== name), entry].map((e) => `${e}\0`).join(""));
}

// A teammate's commit on main that adds `path`, as it arrives from macOS or Linux: this machine never writes the
// file (Git on Windows would not), so the checkout keeps what it had.
function teammateCommits(pd: string, path: string, text: string): void {
  const blob = rawGit(pd, ["hash-object", "-w", "--stdin"], text);
  const tree = treeWith(pd, rawGit(pd, ["rev-parse", "HEAD^{tree}"]), path.split("/"), blob);
  const commit = rawGit(pd, [...ID, "commit-tree", tree, "-p", "HEAD", "-m", `add ${path}`]);
  rawGit(pd, ["update-ref", "refs/heads/main", commit]);
}

// The person answers yes, recorded by the human-turn hook with its guard on, and the agent runs the setter on that
// message, as the Construction protocol says: its notice, and the next step asks no second Plan Approval.
function personSaysYes(pd: string): void {
  const env: NodeJS.ProcessEnv = { ...ISOLATED_GIT_ENV, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_UNATTENDED;
  const turn = spawnSync(process.execPath, [join(AIDLC_SRC, "tools/aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: pd, env, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "device-names", prompt: "yes" }),
  });
  expect(turn.status, `${turn.stdout}${turn.stderr}`).toBe(0);
  const human = readAuditShardEvents(pd).findLast((row) => row.event === "HUMAN_TURN")!;
  const id = auditBlockField(human.block, "Message Id")!;
  const chat = readMessage(pd, id)?.session;
  const inChat = chat ? { ...env, AIDLC_SESSION_OVERRIDE: chat } : env;
  const set = spawnSync(process.execPath, [
    join(AIDLC_SRC, "tools/aidlc-state.ts"), "set-construction-execution", "serial", "--message", id, "--project-dir", pd,
  ], { cwd: pd, env: inChat, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) });
  expect(set.status, `${set.stdout}${set.stderr}`).toBe(0);
  expect(JSON.parse(set.stdout).notice).toBe(
    "Construction now builds the Units one after another (it built the Units in parallel). You can switch back any time.",
  );
  const next = runOrchestrateNext(join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"), pd, [], { cwd: pd, env: inChat });
  expect(next.status, next.out).toBe(0);
  const directive = next.directive as { plan_approval?: { status?: string } };
  expect(directive.plan_approval?.status ?? "approved").toBe("approved");
  expect(JSON.stringify(directive)).not.toContain("Approve Plan");
}

test.skipIf(WINDOWS)("on macOS and Linux, files named con.ts and aux.c are built at the same time and the Unit lands with them", () => {
  const pd = withFiles({ "src/lib/con.ts": "export const con = 1;\n", "src/aux.c": "int aux(void) { return 0; }\n" });
  const prepared = prepare(pd);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  expect(existsSync(wt(pd))).toBe(true);
  writeUnitSource(pd, "alpha", 2);
  writeFileSync(join(wt(pd), "src", "aux.c"), "int aux(void) { return 2; }\n");
  const checked = swarm(pd, ["check", "alpha"]);
  expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
  reviewRevisedSource(pd, "alpha", ["src/alpha.ts", "src/aux.c"]);
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
  const merged = runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit("alpha"), "--target", "main", "--strategy", "squash", "--project-dir", pd,
  ]);
  expect(merged.code, `${merged.out}\n${merged.err}`).toBe(0);
  expect(readFileSync(join(pd, "src", "aux.c"), "utf-8")).toBe("int aux(void) { return 2; }\n");
  expect(readFileSync(join(pd, "src", "lib", "con.ts"), "utf-8")).toBe("export const con = 1;\n");
  expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toContain("alpha = 2;");
});

test.skipIf(WINDOWS)("on macOS and Linux, a committed space named aux does not stop building the Units at the same time", () => {
  const pd = fixtureWithSource((code) => {
    const made = runCheckpointTool(code, "tools/aidlc-utility.ts", ["space-create", "aux", "--project-dir", code]);
    expect(made.code, `${made.out}\n${made.err}`).toBe(0);
  });
  expect(git(pd, ["ls-files", "aidlc/spaces/aux"])).not.toBe("");
  const prepared = prepare(pd);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  expect(existsSync(wt(pd))).toBe(true);
});

test.skipIf(!WINDOWS)("on Windows, a teammate's src/aux.c: the person reads that Git on Windows does not allow it, and their yes goes on", () => {
  const pd = fixture();
  teammateCommits(pd, "src/aux.c", "int aux(void) { return 0; }\n");
  approvePlan(pd, "alpha", "after-teammate");
  expect(refusal(prepare(pd))).toBe(gitOnWindows("aux.c", "src/aux.c"));
  expect(existsSync(wt(pd))).toBe(false);
  personSaysYes(pd);
});

test.skipIf(!WINDOWS)("on Windows, a bare device name deeper in the project is named with its own path", () => {
  const pd = fixture();
  teammateCommits(pd, "src/lib/nul", "nothing\n");
  approvePlan(pd, "alpha", "after-teammate");
  expect(refusal(prepare(pd))).toBe(gitOnWindows("nul", "src/lib/nul"));
  expect(existsSync(wt(pd))).toBe(false);
});

test.skipIf(!WINDOWS)("on Windows, a folder named for a device reads the sentence for any other cause", () => {
  const pd = fixture();
  teammateCommits(pd, "src/con/a.ts", "export const a = 1;\n");
  approvePlan(pd, "alpha", "after-teammate");
  expect(refusal(prepare(pd))).toBe(NO_SEPARATE_COPY);
  expect(existsSync(wt(pd))).toBe(false);
});

test.skipIf(WINDOWS)("on macOS and Linux, aux.c under a folder whose name ends in a dot reads the sentence for any other cause", () => {
  const pd = withFiles({ "src/notes./aux.c": "int aux(void) { return 0; }\n" });
  expect(git(pd, ["ls-files", "src"]).split("\n")).toContain("src/notes./aux.c");
  expect(refusal(prepare(pd))).toBe(NO_SEPARATE_COPY);
  expect(existsSync(wt(pd))).toBe(false);
});

test("a committed name ending in a dot: the person reads why and is offered one after another, and their yes goes on", () => {
  let pd: string;
  if (WINDOWS) {
    pd = fixture();
    teammateCommits(pd, "src/notes.", "notes\n");
    approvePlan(pd, "alpha", "after-teammate");
  } else {
    pd = withFiles({ "src/notes.": "notes\n" });
    expect(git(pd, ["ls-files", "src"]).split("\n")).toContain("src/notes.");
  }
  expect(refusal(prepare(pd))).toBe(NO_SEPARATE_COPY);
  expect(existsSync(wt(pd))).toBe(false);
  personSaysYes(pd);
});

test("a change that is not committed reads the not-committed line", () => {
  const pd = fixture();
  writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
  approvePlan(pd, "alpha", "uncommitted");
  expect(refusal(prepare(pd))).toBe(notCommitted("src/alpha.ts (changed)"));
  expect(existsSync(wt(pd))).toBe(false);
});

test("a new file never added, a staged change, and a change made after approval under Guard Policy off each name their file", () => {
  const added = fixture();
  writeFileSync(join(added, "src", "new.ts"), "export const fresh = 1;\n");
  approvePlan(added, "alpha", "new-file");
  expect(refusal(prepare(added))).toBe(notCommitted("src/new.ts (new)"));

  const staged = fixture();
  writeFileSync(join(staged, "src", "alpha.ts"), "export const alpha = 8;\n");
  git(staged, ["add", "src/alpha.ts"]);
  approvePlan(staged, "alpha", "staged");
  expect(refusal(prepare(staged))).toBe(notCommitted("src/alpha.ts (changed)"));

  // Guard Policy off keeps a change made after approval; the commit still has to hold it.
  const off = fixture(["alpha"], undefined, false, null, "off");
  approvePlan(off, "alpha", "before-change");
  writeFileSync(join(off, "src", "alpha.ts"), "export const alpha = 7;\n");
  expect(refusal(prepare(off))).toBe(notCommitted("src/alpha.ts (changed)"));
  expect(existsSync(wt(off))).toBe(false);
});
