// covers: a Unit pushed from where the person was while main changed one of its
// own files on the remote. The fact is read once, at the push that made the
// branch (mainChangedUnder over the Unit's own paths), and kept as an engine
// mark for that pushed head; every other push, and every other file, leaves no
// mark. Real clones of bare remotes, through the shipped tools.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditBlockField, clearEngineAskMark, engineAskMark, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
// Read by name at each call, so a case red before these exist fails on its own.
import * as unitTool from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import {
  bashLine,
  cleanupTeamBuild,
  cloneOf,
  commitMessage,
  ENV,
  finishBuild,
  git,
  hook,
  next,
  personsChat,
  refundsTakenInClone,
  run,
  TICKET_HOOK_WORDS,
  TICKET_RULE_WORDS,
  tempDir,
  ticketKeyHook,
  ticketKeyRule,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const README = ["# billing", "", "Pays out.", "", "Keeps a ledger.", ""].join("\n");

// Someone else's commit on the host's main.
function onHostMain(host: string, path: string, text: string, label: string): void {
  const other = cloneOf(host, label);
  mkdirSync(join(other, ...path.split("/").slice(0, -1)), { recursive: true });
  writeFileSync(join(other, path), text);
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", `${label}: ${path}`]);
  git(other, ["push", "-q", "origin", "HEAD:main"]);
}

// Code Generation of refunds writing `writes` in billing, with its manifest.
function codeWrote(alice: string, record: string, writes: Record<string, string>): void {
  for (const [path, text] of Object.entries(writes)) {
    mkdirSync(join(alice, "billing", ...path.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(alice, "billing", path), text);
  }
  const stage = join(record, "construction", "refunds", "code-generation");
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "source-manifest.json"), `${JSON.stringify({
    stage: "code-generation",
    unit: "refunds",
    version: 1,
    writes: Object.keys(writes).map((path) => ({ repo: "billing", path })),
  }, null, 2)}\n`);
  writeFileSync(join(stage, "code-summary.md"), "# Code summary\n\nRefunds.\n");
}

// A teammate whose billing main has the longer README, then main moves on the
// host after it: their main is older than the remote's from here on.
function takenThenMainMoves(mainChange: Record<string, string>) {
  const taken = refundsTakenInClone();
  onHostMain(taken.hosts.billing, "README.md", README, "bob");
  onHostMain(taken.hosts.billing, "LICENSE", "v1\n", "bob");
  git(join(taken.alice, "billing"), ["pull", "-q", "--ff-only"]);
  for (const [path, text] of Object.entries(mainChange)) onHostMain(taken.hosts.billing, path, text, "carol");
  return taken;
}

const pushedHead = (alice: string): string => git(join(alice, "billing"), ["rev-parse", "refs/heads/refunds"]);
const markAt = (alice: string): unknown => engineAskMark(alice, unitTool.mainMovedMark("refunds", pushedHead(alice)));

describe("main moved under a Unit, read at its push", () => {
  test("main changed a file the Unit changes and the branch starts where they are: the push keeps the mark for its head", () => {
    const { alice, record } = takenThenMainMoves({ "README.md": README.replace("# billing", "# Billing service") });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    // The branch started where she was: origin/main is not in it.
    expect(spawnSync("git", ["merge-base", "--is-ancestor", "origin/main", "refunds"], { cwd: join(alice, "billing") }).status).toBe(1);
    expect(markAt(alice)).not.toBeNull();
    // The push itself says nothing new.
    expect(String(pushed.json?.notice ?? "")).not.toContain("origin/main in billing has a change");
  });

  test("main moved but changed only other files: the branch starts from it, and no mark", () => {
    const { alice, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(markAt(alice)).toBeNull();
  });

  test("main did not move: no mark", () => {
    const { alice, record } = takenThenMainMoves({});
    codeWrote(alice, record, { "lib/refund.ts": "export const refund = 1;\n" });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(markAt(alice)).toBeNull();
  });

  test("a commit of theirs that comes along changes a file main changed, and the Unit's own files do not: no mark", () => {
    const { alice, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    const billing = join(alice, "billing");
    mkdirSync(join(billing, "docs"), { recursive: true });
    writeFileSync(join(billing, "docs", "ops.md"), "Mine.\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "my ops notes"]);
    // Their uncommitted edit keeps git from moving them to origin/main.
    writeFileSync(join(billing, "docs", "ops.md"), "Mine, still editing.\n");
    codeWrote(alice, record, { "lib/refund.ts": "export const refund = 1;\n" });
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(String(pushed.json?.notice)).toContain('your commit not yet on origin/main comes along: "my ops notes"');
    expect(markAt(alice)).toBeNull();
  });

  test("a later push on the branch it made reads nothing again: no mark for its head", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(markAt(alice)).toBeNull();
    // Main then changes the Unit's own file, and the Unit is pushed again on its branch.
    onHostMain(hosts.billing, "README.md", README.replace("Pays out.", "Pays out daily."), "dave");
    git(join(alice, "billing"), ["fetch", "-q", "origin"]);
    writeFileSync(join(alice, "billing", "README.md"), README.replace("Keeps a ledger.", "Keeps a ledger, refunds too."));
    const again = run(UNIT, ["push"], alice);
    expect(again.status, again.out).toBe(0);
    expect(markAt(alice)).toBeNull();
  });
});

describe("mainChangedUnder", () => {
  // A repository with main and a branch off its first commit, each changing what `changes` says.
  function forked(main: Record<string, string>, branch: Record<string, string>): { dir: string; head: string; into: string } {
    const dir = join(tempDir("main-changed"), "repo");
    git(join(dir, ".."), ["init", "-q", "-b", "main", dir]);
    git(dir, ["config", "user.name", "t"]);
    git(dir, ["config", "user.email", "t@example.test"]);
    writeFileSync(join(dir, "a.md"), "a\n");
    writeFileSync(join(dir, "b.md"), "b\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "start"]);
    git(dir, ["branch", "unit"]);
    const commit = (changes: Record<string, string>, message: string): void => {
      for (const [path, text] of Object.entries(changes)) writeFileSync(join(dir, path), text);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
    };
    commit(main, "main moves");
    git(dir, ["switch", "-q", "unit"]);
    commit(branch, "the unit");
    return { dir, head: git(dir, ["rev-parse", "HEAD"]), into: "main" };
  }

  test("names the Unit's files main changed since the branch left it", () => {
    const { dir, head, into } = forked({ "a.md": "a from main\n" }, { "a.md": "a from the unit\n" });
    expect(unitTool.mainChangedUnder(dir, head, into, ["a.md", "b.md"])).toEqual(["a.md"]);
  });

  test("leaves out a file the Unit does not write, and one main and the Unit hold the same", () => {
    const { dir, head, into } = forked({ "a.md": "same\n", "b.md": "b from main\n" }, { "a.md": "same\n" });
    expect(unitTool.mainChangedUnder(dir, head, into, ["a.md"])).toEqual([]);
  });

  test("nothing when the branch already has main", () => {
    const { dir } = forked({ "a.md": "a from main\n" }, { "b.md": "b from the unit\n" });
    git(dir, ["merge", "-q", "--no-edit", "main"]);
    expect(unitTool.mainChangedUnder(dir, git(dir, ["rev-parse", "HEAD"]), "main", ["a.md", "b.md"])).toEqual([]);
  });
});

// Main moved on the host and changed README.md, which the Unit changes too: the
// push makes the branch from where she was. `clash` puts both on one line.
function movedAndPushed(clash = false) {
  const taken = takenThenMainMoves({ "README.md": clash ? README.replace("Keeps a ledger.", "Keeps two ledgers.") : README.replace("# billing", "# Billing service") });
  codeWrote(taken.alice, taken.record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
  const pushed = run(UNIT, ["push"], taken.alice);
  expect(pushed.status, pushed.out).toBe(0);
  return { ...taken, billing: join(taken.alice, "billing") };
}

const OFFER = "origin/main in billing has a change to README.md that refunds's branch does not have, and refunds changes that " +
  "file too, so its pull request may show a clash. Do you want me to bring origin/main into refunds now? I'd merge it with " +
  "your own git and push refunds again.";
const CLASH = "origin/main and refunds both change README.md in billing in ways git cannot put together, so the merge is waiting " +
  "for you there: resolve README.md, and I can finish it and push refunds; or say if you want me to undo it. Nothing was pushed.";
const pushedRows = (alice: string): number => readAuditShardEvents(alice).filter((row) => row.event === "UNIT_PUSHED").length;
const onHost = (host: string, ref: string): string => git(host, ["rev-parse", ref]);
const mergeWaits = (dir: string): boolean => spawnSync("git", ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], { cwd: dir }).status === 0;

describe("the offer after the push, and its yes", () => {
  test("the step after that push offers to bring main in, once", () => {
    const { alice } = movedAndPushed();
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("unit-main-moved");
    expect(ask.question).toBe(OFFER);
    const choices = ask.choices as Array<{ label: string; detail: string; command?: string }>;
    expect(choices.map((choice) => choice.label)).toEqual(["Bring origin/main in", "Not now"]);
    expect(choices[0].detail).toBe("Merges origin/main into refunds with your git and pushes it; nothing is rewritten or forced.");
    expect(choices[0].command).toEndWith("unit push --merge-main");
    expect(choices[1].detail).toBe("refunds stays as it was pushed; say when you want origin/main brought in.");
    const after = next(alice);
    expect(after.ask_type ?? null).not.toBe("unit-main-moved");
    expect(String(after.board_note ?? "")).toContain("unit push --merge-main");
  });

  // A clone that pushes to the person's fork starts the Unit's branch from the team's main all the same.
  test("in a clone that pushes to her fork, the yes says the team's branch by its own name: the latest main", () => {
    const taken = takenThenMainMoves({ "README.md": README.replace("# billing", "# Billing service") });
    codeWrote(taken.alice, taken.record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    const billing = join(taken.alice, "billing");
    const fork = join(tempDir("fork"), "billing-fork.git");
    git(tempDir("fork-parent"), ["init", "-q", "--bare", fork]);
    git(billing, ["remote", "add", "fork", fork]);
    git(billing, ["config", "remote.pushDefault", "fork"]);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    expect(next(taken.alice).question).toBe(OFFER);
    const yes = run(UNIT, ["push", "--merge-main"], taken.alice);
    expect(yes.status, yes.out).toBe(0);
    expect(String(yes.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(onHost(fork, "refunds")).toBe(git(billing, ["rev-parse", "refunds"]));
  });

  test("the yes merges main with her git and pushes refunds; nothing else is recorded, and the offer is not put again", () => {
    const { alice, hosts, billing } = movedAndPushed();
    next(alice);
    const rows = pushedRows(alice);
    const yes = run(UNIT, ["push", "--merge-main"], alice);
    expect(yes.status, yes.out).toBe(0);
    expect(String(yes.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(git(billing, ["log", "-1", "--format=%s", "refunds"])).toBe("Merge remote-tracking branch 'origin/main' into refunds");
    expect(onHost(hosts.billing, "refunds")).toBe(git(billing, ["rev-parse", "refunds"]));
    expect(spawnSync("git", ["merge-base", "--is-ancestor", "main", "refunds"], { cwd: hosts.billing }).status).toBe(0);
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("# Billing service");
    expect(pushedRows(alice)).toBe(rows);
    expect(next(alice).ask_type ?? null).not.toBe("unit-main-moved");
    expect(String(next(alice).board_note ?? "")).not.toContain("--merge-main");
    const again = run(UNIT, ["push", "--merge-main"], alice);
    expect(String(again.json?.notice)).toBe("refunds already has the latest main's changes in billing, so there was nothing to bring in or push.");
  });

  test("a clash is left for her; a plain push and a bare next commit nothing over it; once resolved the same command finishes and pushes", () => {
    const { alice, hosts, billing } = movedAndPushed(true);
    next(alice);
    const before = onHost(hosts.billing, "refunds");
    const yes = run(UNIT, ["push", "--merge-main"], alice);
    expect(yes.status).not.toBe(0);
    expect(String(yes.json?.error)).toBe(CLASH);
    expect(mergeWaits(billing)).toBe(true);
    expect(onHost(hosts.billing, "refunds")).toBe(before);
    const head = git(billing, ["rev-parse", "HEAD"]);
    const plain = run(UNIT, ["push"], alice);
    expect(plain.status).not.toBe(0);
    expect(String(plain.json?.error)).toContain("billing is in the middle of a merge, so nothing was committed or pushed.");
    next(alice);
    expect(git(billing, ["rev-parse", "HEAD"])).toBe(head);
    expect(mergeWaits(billing)).toBe(true);
    expect(readFileSync(join(billing, "README.md"), "utf-8")).toContain("<<<<<<<");
    // Still unresolved: the same line again, nothing committed.
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(CLASH);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    const done = run(UNIT, ["push", "--merge-main"], alice);
    expect(done.status, done.out).toBe(0);
    expect(String(done.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(mergeWaits(billing)).toBe(false);
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("Keeps two ledgers and refunds.");
  });

  // Her word push after the clash line: the merge that line said AI-DLC would
  // finish is finished with her git and git's own merge message, and pushed.
  // Only that merge: one begun by hand, one still to resolve, and any other
  // operation under way stay hers, with the line that says so.
  const UNDER_WAY = "billing is in the middle of a merge, so nothing was committed or pushed. Finish it (git commit) or take it " +
    "back out (git merge --abort), then I can push refunds.";
  test("a clash she resolves, then the word push: the merge the offer began is finished with git's own message, and pushed", () => {
    const { alice, hosts, billing } = movedAndPushed(true);
    next(alice);
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(CLASH);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(String(pushed.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(mergeWaits(billing)).toBe(false);
    expect(git(billing, ["log", "-1", "--format=%s"])).toMatch(/^Merge /);
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("Keeps two ledgers and refunds.");
  });

  test("the offer's merge with a clash still to resolve: the word push says it is under way, and nothing is finished", () => {
    const { alice, billing } = movedAndPushed(true);
    next(alice);
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(CLASH);
    const head = git(billing, ["rev-parse", "HEAD"]);
    const plain = run(UNIT, ["push"], alice);
    expect(plain.status).not.toBe(0);
    expect(String(plain.json?.error)).toBe(UNDER_WAY);
    expect(git(billing, ["rev-parse", "HEAD"])).toBe(head);
    expect(mergeWaits(billing)).toBe(true);
  });

  test("a merge of main she began by hand, with no offer behind it: the word push says it is under way, and nothing is finished", () => {
    const { alice, billing } = movedAndPushed(true);
    clearEngineAskMark(alice, unitTool.mainMovedMark("refunds", pushedHead(alice)));
    git(billing, ["fetch", "-q", "origin", "main"]);
    expect(spawnSync("git", ["merge", "origin/main"], { cwd: billing }).status).not.toBe(0);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    const head = git(billing, ["rev-parse", "HEAD"]);
    const plain = run(UNIT, ["push"], alice);
    expect(plain.status).not.toBe(0);
    expect(String(plain.json?.error)).toBe(UNDER_WAY);
    expect(git(billing, ["rev-parse", "HEAD"])).toBe(head);
    expect(mergeWaits(billing)).toBe(true);
  });

  test("another operation of hers under way while the offer stands (a cherry-pick): the word push says it, and nothing is finished", () => {
    const { alice, billing } = movedAndPushed(true);
    git(billing, ["checkout", "-q", "-b", "side", "origin/main"]);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps a ledger on the side."));
    git(billing, ["commit", "-q", "-am", "side"]);
    git(billing, ["checkout", "-q", "refunds"]);
    expect(spawnSync("git", ["cherry-pick", "side"], { cwd: billing }).status).not.toBe(0);
    const head = git(billing, ["rev-parse", "HEAD"]);
    const plain = run(UNIT, ["push"], alice);
    expect(plain.status).not.toBe(0);
    expect(String(plain.json?.error)).toStartWith("billing is in the middle of a cherry-pick, so nothing was committed or pushed.");
    expect(git(billing, ["rev-parse", "HEAD"])).toBe(head);
  });

  test("a clash she resolves and commits herself: the same command pushes it", () => {
    const { alice, hosts, billing } = movedAndPushed(true);
    next(alice);
    run(UNIT, ["push", "--merge-main"], alice);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["commit", "-q", "-am", "merge main"]);
    const pushed = run(UNIT, ["push", "--merge-main"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(String(pushed.json?.notice)).toBe("The latest main was already in refunds in billing, so I only pushed it.");
    expect(onHost(hosts.billing, "refunds")).toBe(git(billing, ["rev-parse", "HEAD"]));
  });

  test("the undo on her word takes the waiting merge back out; with none waiting, or one she committed, it says so", () => {
    const { alice, billing } = movedAndPushed(true);
    next(alice);
    const head = git(billing, ["rev-parse", "HEAD"]);
    run(UNIT, ["push", "--merge-main"], alice);
    const undone = run(UNIT, ["push", "--undo-merge"], alice);
    expect(undone.status, undone.out).toBe(0);
    expect(String(undone.json?.notice)).toBe("I undid the merge of origin/main into refunds in billing; refunds is as it was there, and nothing was pushed.");
    expect(mergeWaits(billing)).toBe(false);
    expect(git(billing, ["rev-parse", "HEAD"])).toBe(head);
    expect(String(run(UNIT, ["push", "--undo-merge"], alice).json?.notice)).toBe("No merge of origin/main is waiting in billing, so nothing was undone.");
    run(UNIT, ["push", "--merge-main"], alice);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["commit", "-q", "-am", "merge main"]);
    expect(String(run(UNIT, ["push", "--undo-merge"], alice).json?.notice)).toBe("The merge of origin/main is already committed on refunds in billing, so I left it.");
  });

  test("a clash she resolved, then her hook refuses git's merge message at the finish: the merge waits as she resolved it, and her message finishes it", () => {
    const { alice, hosts, billing, record } = movedAndPushed(true);
    next(alice);
    run(UNIT, ["push", "--merge-main"], alice);
    const resolved = README.replace("Keeps a ledger.", "Keeps two ledgers and refunds.");
    writeFileSync(join(billing, "README.md"), resolved);
    git(billing, ["add", "README.md"]);
    ticketKeyHook(billing);
    const refused = run(UNIT, ["push", "--merge-main"], alice);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toBe(`Your hook in billing did not take the merge of origin/main into refunds (${TICKET_HOOK_WORDS}), so ` +
      "the merge is still waiting there as you resolved it, and nothing was pushed. If it is the merge's message, tell me the one " +
      "to use, and I will finish it with that.");
    expect(mergeWaits(billing)).toBe(true);
    expect(readFileSync(join(billing, "README.md"), "utf-8")).toBe(resolved);
    const done = run(UNIT, ["push", "--merge-main", "--commit-message-file", commitMessage(alice, record, "PAY-12 bring main in\n")], alice);
    expect(done.status, done.out).toBe(0);
    expect(git(hosts.billing, ["log", "-1", "--format=%s", "refunds"])).toBe("PAY-12 bring main in");
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("Keeps two ledgers and refunds.");
  });

  test("a clash she resolved, then her hook refuses git's merge message at the word push: the message she gives the push finishes it", () => {
    const { alice, hosts, billing, record } = movedAndPushed(true);
    next(alice);
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(CLASH);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    ticketKeyHook(billing);
    const refused = run(UNIT, ["push"], alice);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toBe(`Your hook in billing did not take the merge of origin/main into refunds (${TICKET_HOOK_WORDS}), so ` +
      "the merge is still waiting there as you resolved it, and nothing was pushed. If it is the merge's message, tell me the one " +
      "to use, and I will finish it with that.");
    const file = commitMessage(alice, record, "PAY-12 bring main in\n");
    const done = run(UNIT, ["push", "--commit-message-file", file], alice);
    expect(done.status, done.out).toBe(0);
    expect(String(done.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(git(hosts.billing, ["log", "-1", "--format=%s", "refunds"])).toBe("PAY-12 bring main in");
    expect(existsSync(join(alice, ...file.split("/")))).toBe(false);
  });

  test("a clash she resolved, then the push question's finish with the Unit's own commit message: the merge keeps git's message, and hers waits for the Unit's commit", () => {
    const { alice, billing, record } = movedAndPushed(true);
    next(alice);
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(CLASH);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    const file = commitMessage(alice, record, "PAY-12 refunds\n");
    const done = run(UNIT, ["push", "--finish-merge", "--commit-message-file", file], alice);
    expect(done.status, done.out).toBe(0);
    expect(git(billing, ["log", "-1", "--format=%s", "refunds"])).toMatch(/^Merge /);
    expect(existsSync(join(alice, ...file.split("/")))).toBe(true);
  });

  test("git refuses the merge commit for a reason of its own (signing): its words, the merge undone, never their hook's", () => {
    const { alice, billing } = movedAndPushed();
    next(alice);
    git(billing, ["config", "commit.gpgsign", "true"]);
    git(billing, ["config", "gpg.program", join(tempDir("no-gpg"), "gpg")]);
    const refused = String(run(UNIT, ["push", "--merge-main"], alice).json?.error);
    expect(refused).toStartWith('origin/main could not be merged into refunds in billing: git says "');
    expect(refused).toContain("Nothing was merged or pushed. Say when to try again.");
    expect(mergeWaits(billing)).toBe(false);
  });

  test("git refuses the finish of a merge she resolved for a reason of its own: its words, and the merge still waits as she resolved it", () => {
    const { alice, billing } = movedAndPushed(true);
    next(alice);
    run(UNIT, ["push", "--merge-main"], alice);
    const resolved = README.replace("Keeps a ledger.", "Keeps two ledgers and refunds.");
    writeFileSync(join(billing, "README.md"), resolved);
    git(billing, ["add", "README.md"]);
    git(billing, ["config", "commit.gpgsign", "true"]);
    git(billing, ["config", "gpg.program", join(tempDir("no-gpg"), "gpg")]);
    const refused = String(run(UNIT, ["push", "--merge-main"], alice).json?.error);
    expect(refused).toStartWith('The merge of origin/main into refunds in billing could not be finished: git says "');
    expect(refused).toContain("It is still waiting there as you resolved it, and nothing was pushed. Say when to try again.");
    expect(mergeWaits(billing)).toBe(true);
    expect(readFileSync(join(billing, "README.md"), "utf-8")).toBe(resolved);
  });

  test("the undo where git cannot take the waiting merge back out says git's words, and the merge still waits", () => {
    const { alice, billing } = movedAndPushed(true);
    next(alice);
    run(UNIT, ["push", "--merge-main"], alice);
    // Another git of hers holds the index.
    const lock = join(billing, ".git", "index.lock");
    writeFileSync(lock, "");
    const said = String(run(UNIT, ["push", "--undo-merge"], alice).json?.notice);
    rmSync(lock);
    expect(said).toStartWith('The merge of origin/main into refunds in billing could not be undone: git says "');
    expect(said).toEndWith("It is still waiting there: resolve it and I can finish it, or say when to try the undo again.");
    expect(mergeWaits(billing)).toBe(true);
  });

  test("her change in a file main changes stops it before anything merges; a change in another file rides along", () => {
    const { alice, billing } = movedAndPushed();
    next(alice);
    writeFileSync(join(billing, "README.md"), `${README.replace("Keeps a ledger.", "Keeps a ledger and refunds.")}mine\n`);
    // Her README edit is also a Unit file: the Unit's own line says so first.
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(
      "refunds's README.md in billing has a change that is not committed, so nothing was merged or pushed. Once it is pushed with " +
        "refunds, or put aside, I can bring origin/main in.");
    git(billing, ["checkout", "--", "README.md"]);
    writeFileSync(join(billing, "LICENSE"), "v1, mine\n");
    const yes = run(UNIT, ["push", "--merge-main"], alice);
    expect(yes.status, yes.out).toBe(0);
    expect(readFileSync(join(billing, "LICENSE"), "utf-8")).toBe("v1, mine\n");
  });

  test("a file of hers where main adds one, and a tracked change in a file main changes: nothing merged", () => {
    const { alice, hosts, billing } = movedAndPushed();
    next(alice);
    onHostMain(hosts.billing, "docs/notes.md", "from main\n", "erin");
    mkdirSync(join(billing, "docs"), { recursive: true });
    writeFileSync(join(billing, "docs", "notes.md"), "mine\n");
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(
      "origin/main adds docs/notes.md in billing, where you have a file of your own, so nothing was merged or pushed. Once it is " +
        "moved or put aside, I can bring origin/main in.");
    expect(readFileSync(join(billing, "docs", "notes.md"), "utf-8")).toBe("mine\n");
    renameSync(join(billing, "docs", "notes.md"), join(billing, "docs", "notes-mine.md"));
    onHostMain(hosts.billing, "LICENSE", "v2\n", "frank");
    writeFileSync(join(billing, "LICENSE"), "v1, mine\n");
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.error)).toBe(
      "Your change to LICENSE in billing is in a file origin/main changes, so nothing was merged or pushed. Once it is committed or " +
        "put aside, I can bring origin/main in.");
    expect(mergeWaits(billing)).toBe(false);
  });

  test("her hook refuses git's merge message: undone, with the offer; her message then makes the merge", () => {
    const { alice, hosts, billing, record } = movedAndPushed();
    next(alice);
    ticketKeyHook(billing);
    const refused = run(UNIT, ["push", "--merge-main"], alice);
    expect(String(refused.json?.error)).toBe(`Your hook in billing did not take the merge of origin/main into refunds (${TICKET_HOOK_WORDS}), so I ` +
      "undid it, and nothing was pushed. If it is the merge's message, tell me the one to use, and I will merge with that.");
    expect(mergeWaits(billing)).toBe(false);
    const yes = run(UNIT, ["push", "--merge-main", "--commit-message-file", commitMessage(alice, record, "PAY-12 bring main in\n")], alice);
    expect(yes.status, yes.out).toBe(0);
    expect(git(hosts.billing, ["log", "-1", "--format=%s", "refunds"])).toBe("PAY-12 bring main in");
  });

  test("the host refuses the merge's push for its message: the merge stays here, and her message goes on it", () => {
    const { alice, hosts, billing, record } = movedAndPushed();
    next(alice);
    ticketKeyRule(hosts.billing);
    const was = git(billing, ["rev-parse", "--short", "refunds"]);
    const refused = run(UNIT, ["push", "--merge-main"], alice);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toBe(`Merged origin/main into refunds in billing, and the push was refused: ${TICKET_RULE_WORDS} ` +
      `(pre-receive hook declined). The merge stays here; refunds was at ${was} before it. If it is the merge's message, tell me the ` +
      "one to use, and I will merge with that and push again.");
    const yes = run(UNIT, ["push", "--merge-main", "--commit-message-file", commitMessage(alice, record, "PAY-12 bring main in\n")], alice);
    expect(yes.status, yes.out).toBe(0);
    expect(git(hosts.billing, ["log", "-1", "--format=%s", "refunds"])).toBe("PAY-12 bring main in");
    expect(git(billing, ["rev-parse", "refunds^2"]).length).toBeGreaterThan(0);
  });

  // The Unit redone from the newer main after its merge of main went: its next push asks for the replace.
  function redoneOnMain(alice: string, billing: string): string {
    git(billing, ["fetch", "-q", "origin"]);
    git(billing, ["switch", "-q", "main"]);
    git(billing, ["branch", "-q", "-D", "refunds"]);
    git(billing, ["switch", "-q", "-c", "refunds", "origin/main"]);
    writeFileSync(join(billing, "README.md"), `${readFileSync(join(billing, "README.md"), "utf-8")}Refunds, again.\n`);
    return String(run(UNIT, ["push"], alice).json?.error);
  }

  test("a clean merge of main the yes pushed: a later replace leases on it as on its own push", () => {
    const { alice, hosts, billing } = movedAndPushed();
    next(alice);
    expect(run(UNIT, ["push", "--merge-main"], alice).status).toBe(0);
    expect(redoneOnMain(alice, billing)).toContain("Ask the person whether to replace refunds there with this build");
    const replaced = run(UNIT, ["push", "--replace"], alice);
    expect(replaced.status, replaced.out).toBe(0);
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("Refunds, again.");
  });

  test("a merge whose clash was resolved: a later replace is refused, so the resolution is never dropped", () => {
    const { alice, hosts, billing } = movedAndPushed(true);
    next(alice);
    run(UNIT, ["push", "--merge-main"], alice);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    expect(run(UNIT, ["push", "--merge-main"], alice).status).toBe(0);
    const resolved = git(hosts.billing, ["rev-parse", "refunds"]);
    // The resolved merge is a change of its own: only the new branch is offered, and it is said to stay behind.
    const offered = redoneOnMain(alice, billing);
    expect(offered).toContain("Ask the person whether to push it as a new branch, refunds-2 (that commit stays on refunds there and is not in " +
      "the new branch; it needs a pull request of its own); on their yes, run `");
    expect(offered).not.toContain("--replace");
    const refused = run(UNIT, ["push", "--replace"], alice);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toContain("is not where this build's last push left it, so it was not replaced, and nothing was pushed.");
    expect(git(hosts.billing, ["rev-parse", "refunds"])).toBe(resolved);
  });

  test("the fetch refused: nothing merged, and the way on", () => {
    const { alice, billing } = movedAndPushed();
    next(alice);
    git(billing, ["remote", "set-url", "origin", join(tempDir("gone"), "nowhere.git")]);
    const said = String(run(UNIT, ["push", "--merge-main"], alice).json?.error);
    expect(said).toStartWith('origin/main could not be fetched in billing: git says "');
    expect(said).toEndWith("Nothing was merged or pushed. Say when to try again.");
    expect(mergeWaits(billing)).toBe(false);
  });

  test("not offered while a push is due, at an unsent result, or for a build whose branch started from main", () => {
    const { alice, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    expect(next(alice).ask_type ?? null).not.toBe("unit-main-moved");
    expect(String(run(UNIT, ["push", "--merge-main"], alice).json?.notice)).toBe(
      "No merge of the branch refunds merges into was offered or asked for, so nothing was merged or pushed.");
  });

  test("the person asks in their own words with no offer behind it: main is brought in, recorded with their words, and that turn is used once", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    onHostMain(hosts.billing, "README.md", README.replace("# billing", "# Billing service"), "dave");
    const chat = personsChat("t-unit-main-moved-words");
    const words = "please bring main into my refunds branch";
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "t-unit-main-moved-words", prompt: words }).status).toBe(0);
    const yes = run(UNIT, ["push", "--merge-main"], alice, chat);
    expect(yes.status, yes.out).toBe(0);
    expect(String(yes.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("# Billing service");
    const rows = readAuditShardEvents(alice).filter((row) => row.event === "QUESTION_ANSWERED" && row.block.includes("unit-main-moved"));
    expect(rows.length).toBe(1);
    expect(rows[0].block).toContain(words);
    // No question was put: the row says so, and its answer is their own words, never a choice's label.
    expect(auditBlockField(rows[0].block, "Question")).toBe("(not put; the person asked) Bring origin/main into refunds");
    expect(auditBlockField(rows[0].block, "Answer")).toBe(words);
    // The same turn does not lift it twice.
    onHostMain(hosts.billing, "README.md", README.replace("# billing", "# Billing, again"), "erin");
    expect(String(run(UNIT, ["push", "--merge-main"], alice, chat).json?.notice)).toBe(
      "No merge of the branch refunds merges into was offered or asked for, so nothing was merged or pushed.");
  });

  // A host that runs the command where git cannot fetch (a sandbox that keeps .git read-only) and then runs it again
  // where it can, on the same message: their word is used by the run that does the work, not by the one that stopped.
  test("asked in their own words, the first run stops at the fetch: the same message run again brings main in, and its one row is written by that run", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    onHostMain(hosts.billing, "README.md", README.replace("# billing", "# Billing service"), "dave");
    const chat = personsChat("t-unit-main-moved-words-rerun");
    const words = "please bring main into my refunds branch";
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "t-unit-main-moved-words-rerun", prompt: words }).status).toBe(0);
    const rows = (): string[] => readAuditShardEvents(alice)
      .filter((row) => row.event === "QUESTION_ANSWERED" && auditBlockField(row.block, "Question Type") === "unit-main-moved")
      .map((row) => String(auditBlockField(row.block, "Answer")));
    const billing = join(alice, "billing");
    const address = git(billing, ["remote", "get-url", "origin"]);
    git(billing, ["remote", "set-url", "origin", join(tempDir("gone"), "nowhere.git")]);
    const stopped = run(UNIT, ["push", "--merge-main"], alice, chat);
    expect(String(stopped.json?.error)).toStartWith('origin/main could not be fetched in billing: git says "');
    expect(rows()).toEqual([]);
    git(billing, ["remote", "set-url", "origin", address]);
    const again = run(UNIT, ["push", "--merge-main"], alice, chat);
    expect(again.status, again.out).toBe(0);
    expect(String(again.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("# Billing service");
    expect(rows()).toEqual([words]);
    // Used once: a run after the work, with no new message, is the not-asked line.
    expect(String(run(UNIT, ["push", "--merge-main"], alice, chat).json?.notice)).toBe(
      "No merge of the branch refunds merges into was offered or asked for, so nothing was merged or pushed.");
    expect(rows()).toEqual([words]);
  });

  test("the person asks in their own words while another question is on screen, with no offer behind it: main is brought in, recorded with that message and their words", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    onHostMain(hosts.billing, "README.md", README.replace("# billing", "# Billing service"), "dave");
    // Her copy of the requirements changed, so her build has a question of its own to ask.
    const copy = join(record, "inception", "requirements-analysis", "requirements.md");
    writeFileSync(copy, `${readFileSync(copy, "utf-8")}\nFR9 refunds in parts.\n`);
    const session = "t-unit-main-moved-held";
    const chat = personsChat(session);
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: session, prompt: "/aidlc" }).status).toBe(0);
    // Another of AI-DLC's questions is on screen in this chat, and no merge of main was offered.
    const asked = next(alice, chat);
    expect([asked.kind, asked.ask_type === "unit-main-moved"], JSON.stringify(asked).slice(0, 600)).toEqual(["ask", false]);
    const words = "please bring main into my refunds branch";
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words }).status).toBe(0);
    const turn = readAuditShardEvents(alice).findLast((row) => row.event === "HUMAN_TURN");
    expect(auditBlockField(turn!.block, "Open Question")).toBe(String(asked.ask_type));
    const yes = run(UNIT, ["push", "--merge-main"], alice, chat);
    expect(yes.status, yes.out).toBe(0);
    expect(String(yes.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("# Billing service");
    const rows = readAuditShardEvents(alice).filter((row) => row.event === "QUESTION_ANSWERED" && row.block.includes("unit-main-moved"));
    expect(rows.map((row) => [auditBlockField(row.block, "Message Id"), auditBlockField(row.block, "Answer")]))
      .toEqual([[auditBlockField(turn!.block, "Message Id"), words]]);
  });

  test("asked in their own words, the merge stops at a clash; resolved, the word push finishes it and pushes, with no offer put over it", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    onHostMain(hosts.billing, "README.md", README.replace("Keeps a ledger.", "Keeps two ledgers."), "dave");
    const chat = personsChat("t-unit-main-moved-words-clash");
    const words = "please bring main into my refunds branch";
    expect(hook(alice, chat, { hook_event_name: "UserPromptSubmit", session_id: "t-unit-main-moved-words-clash", prompt: words }).status).toBe(0);
    const rows = (): string[] => readAuditShardEvents(alice)
      .filter((row) => row.event === "QUESTION_ANSWERED" && auditBlockField(row.block, "Question Type") === "unit-main-moved")
      .map((row) => String(auditBlockField(row.block, "Answer")));
    expect(String(run(UNIT, ["push", "--merge-main"], alice, chat).json?.error)).toBe(CLASH);
    // Their word's row is written by the run that left the clash for them, once.
    expect(rows()).toEqual([words]);
    const billing = join(alice, "billing");
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    expect(next(alice).ask_type ?? null).not.toBe("unit-main-moved");
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(String(pushed.json?.notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(mergeWaits(billing)).toBe(false);
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("Keeps two ledgers and refunds.");
    expect(rows()).toEqual([words]);
  });

  test("an agent with no turn of the person's behind the switch merges nothing", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "docs/ops.md": "On call.\n" });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    onHostMain(hosts.billing, "README.md", README.replace("# billing", "# Billing service"), "dave");
    const before = git(hosts.billing, ["rev-parse", "refunds"]);
    const said = run(UNIT, ["push", "--merge-main"], alice, personsChat("t-unit-main-moved-no-turn"));
    expect(String(said.json?.notice)).toBe("No merge of the branch refunds merges into was offered or asked for, so nothing was merged or pushed.");
    expect(git(hosts.billing, ["rev-parse", "refunds"])).toBe(before);
  });
});

// The commands for her words in the note for the agent: over a build of hers that is over and pushed, on every
// step, a question's too, the offer's commands when it was put and the push to her fork; on a build that is not over,
// only on the steps that are not a question, after the offer; never while its result waits (put off, or not taken).
describe("the commands for her words over her build", () => {
  // After the offer: on a build that is not over, the merge and its undo as the offer's own choice names them
  // (`aidlc.ts unit push`); over a build that is over, as the unit tool script runs them (`aidlc-unit.ts push`).
  const offeredAs = (via: string): string => "When the person asks to bring origin/main into refunds, or says a merge of it is " +
    `resolved, run \`[^\`]+${via} --merge-main\`; when they ask to undo a merge of it that waits, run \`[^\`]+${via} --undo-merge\``;
  const OFFERED = offeredAs("/aidlc\\.ts unit push");
  const OFFERED_OVER = offeredAs("/aidlc-unit\\.ts push");
  const named = (step: Record<string, unknown>): string => String(step.board_note ?? "");

  test("over a build that is over, after the offer: the offer's commands, the offer's question included, and the push to her fork once her clone has one", () => {
    const { alice, record } = takenThenMainMoves({ "README.md": README.replace("# billing", "# Billing service") });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    finishBuild(record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("unit-main-moved");
    expect(named(ask), JSON.stringify(ask).slice(0, 800)).toMatch(new RegExp(`${OFFERED_OVER}; tell them in plain words what it reports\\.`));
    expect(named(ask)).not.toContain("push --to-fork");
    // refunds's record is in checkout-api: her fork of it, as one remote of her clone there.
    const fork = join(tempDir("fork"), "checkout-api-fork.git");
    git(tempDir("fork-parent"), ["init", "-q", "--bare", fork]);
    git(join(alice, "checkout-api"), ["remote", "add", "fork", fork]);
    const after = next(alice);
    expect(named(after), JSON.stringify(after).slice(0, 800)).toMatch(new RegExp(`${OFFERED_OVER}; when they ask to push refunds to ` +
      "their fork, run `[^`]+/aidlc-unit\\.ts push --to-fork`; tell them in plain words what it reports\\."));
  });

  test("over a build that is over, after the offer: no push to her fork where that fork's push address is the plan's repository", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "README.md": README.replace("# billing", "# Billing service") });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    finishBuild(record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const fork = join(tempDir("fork"), "checkout-api-fork.git");
    git(tempDir("fork-parent"), ["init", "-q", "--bare", fork]);
    const api = join(alice, "checkout-api");
    git(api, ["remote", "add", "fork", fork]);
    git(api, ["config", "remote.fork.pushurl", hosts["checkout-api"]]);
    const step = next(alice);
    expect(named(step), JSON.stringify(step).slice(0, 800)).toMatch(new RegExp(`${OFFERED_OVER}; tell them in plain words what it reports\\.`));
    expect(named(step)).not.toContain("push --to-fork");
  });

  // Reached by the offer's yes, as here, and by an ask in her own words that stops at a clash, whose stop notes the
  // offer's marks: either way the next step is the form after the offer.
  test("over a build that is over, a merge of main that stops at a clash: the next step names the merge and its undo as the unit tool runs them, and each, run as named, does its work", () => {
    const { alice, hosts, record } = takenThenMainMoves({ "README.md": README.replace("Keeps a ledger.", "Keeps two ledgers.") });
    codeWrote(alice, record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    finishBuild(record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    const offer = next(alice);
    expect(offer.ask_type, JSON.stringify(offer).slice(0, 600)).toBe("unit-main-moved");
    const yes = run(UNIT, ["push", "--merge-main"], alice);
    expect(String(yes.json?.error), yes.out).toBe(CLASH);
    const billing = join(alice, "billing");
    const step = next(alice);
    expect(named(step), JSON.stringify(step).slice(0, 800)).toMatch(new RegExp(`${OFFERED_OVER}; tell them in plain words what it reports\\.`));
    const via = (flag: string): string => new RegExp(`\`([^\`]+/aidlc-unit\\.ts push ${flag})\``).exec(named(step))![1];
    // As the agent runs them, from the project's own tool tree.
    cpSync(AIDLC_SRC, join(alice, ".claude"), { recursive: true });
    const asNamed = (command: string): Record<string, unknown> => {
      const ran = spawnSync("bash", ["-c", bashLine(command)], { cwd: alice, encoding: "utf-8", env: ENV });
      return JSON.parse(`${ran.stdout ?? ""}${ran.stderr ?? ""}`.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
    };
    expect(String(asNamed(via("--undo-merge")).notice)).toBe(
      "I undid the merge of origin/main into refunds in billing; refunds is as it was there, and nothing was pushed.");
    expect(mergeWaits(billing)).toBe(false);
    // Run again, the merge stops at the clash once more; resolved, the same command finishes it and pushes.
    expect(String(asNamed(via("--merge-main")).error)).toBe(CLASH);
    writeFileSync(join(billing, "README.md"), README.replace("Keeps a ledger.", "Keeps two ledgers and refunds."));
    git(billing, ["add", "README.md"]);
    expect(String(asNamed(via("--merge-main")).notice)).toBe("I brought the latest main into refunds in billing and pushed it.");
    expect(mergeWaits(billing)).toBe(false);
    expect(git(hosts.billing, ["show", "refunds:README.md"])).toContain("Keeps two ledgers and refunds.");
  });

  test("on a build that is not over: the offer's question carries no note, and the step after it the offer's commands only", () => {
    const { alice } = movedAndPushed();
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 600)).toBe("unit-main-moved");
    expect(ask.board_note).toBeUndefined();
    const after = next(alice);
    expect(after.kind).not.toBe("ask");
    expect(named(after)).toMatch(new RegExp(`${OFFERED}; tell them in plain words what it reports\\.`));
    expect(named(after)).not.toContain("push --to-fork");
  });

  test("over a build that is over whose push was put off, or whose result its repository did not take: no step names them", () => {
    const later = refundsTakenInClone();
    codeWrote(later.alice, later.record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    finishBuild(later.record);
    expect(run(UNIT, ["push", "--later"], later.alice).status).toBe(0);
    expect(readFileSync(join(later.record, "aidlc-state.md"), "utf-8")).toContain("- **Unit Push**: later");
    const unsent = refundsTakenInClone();
    codeWrote(unsent.alice, unsent.record, { "README.md": README.replace("Keeps a ledger.", "Keeps a ledger and refunds.") });
    finishBuild(unsent.record);
    // refunds's record is in checkout-api, whose host refuses records by a rule.
    const refuses = join(unsent.hosts["checkout-api"], "hooks", "pre-receive");
    writeFileSync(refuses, "#!/bin/sh\nwhile read old new ref; do case \"$ref\" in refs/aidlc/claims/*|refs/heads/aidlc/claims/*) echo 'closed' >&2; exit 1;; esac; done\n");
    chmodSync(refuses, 0o755);
    expect(run(UNIT, ["push"], unsent.alice).status).toBe(0);
    expect(readFileSync(join(unsent.record, "aidlc-state.md"), "utf-8")).toContain("- **Unit Push**: unsent");
    for (const alice of [later.alice, unsent.alice]) {
      for (const step of [next(alice), next(alice)]) {
        expect(JSON.stringify(step), JSON.stringify(step).slice(0, 600)).not.toContain("push --merge-main");
        expect(JSON.stringify(step)).not.toContain("push --to-fork");
      }
    }
  });
});
