// covers: function:quietReadLimitMs, function:readTimeAfter, function:readTimesHome, function:lookAt
//
// How long AI-DLC waits for the team's repository on a computer where it answers slowly: about three times as long
// as reading it has taken lately there, at least five seconds and at most thirty; thirty after a read that ran out of
// time; five for an hour after even thirty was not enough; in one step a repository that ran out of time is not
// waited for again, and thirty seconds is waited at most once. What it keeps is one record of read times in the
// workspace's own git-ignored engine folder, for a repository by the key its copies already have, never with an
// address in it.
//
// The rule's two functions are read with the clock handed in. The steps hold a read the way the cases beside them
// do: git's pack hook, in a config file of the case's own, given to one step's environment only (the hold waits
// before anything is packed, so a fetch with news is held and one with nothing new is not); and for the lead's
// results check, whose ls-remote has nothing to pack, an ssh stand-in of the case's own on that step's
// GIT_SSH_COMMAND, as t-plan-read's silent cases name one. A step works out each repository's wait once, at its
// first read, so an unheld read before a held one does not move it.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as unitTools from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { repoCopyKey } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { fixtureIntentId8 } from "../harness/fixtures.ts";
import { oneRepoTeams } from "../harness/own-repo-teams.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import {
  cleanupTeamBuild,
  cloneOf,
  codeGenerated,
  ENV,
  finishBuild,
  git,
  HOME_RECORD,
  hook,
  inSpace,
  mergeOnHost,
  next,
  ORCH,
  personsChat,
  refundsTaken,
  run,
  takeIn,
  teamWorkspace,
  tempDir,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

type Env = NodeJS.ProcessEnv;
type Step = Record<string, unknown>;
interface ReadTime { read_ms?: number; missed_ms?: number; at: string }
interface ReadDone { ok: boolean; ms: number; timedOut: boolean; refused: boolean }

// The rule, read from the shipped tree; at a tree without it each case fails on its own.
const rule = unitTools as unknown as Partial<{
  quietReadLimitMs: (entry: ReadTime | null | undefined, nowMs: number, longWaitSpent?: boolean) => number;
  readTimeAfter: (entry: ReadTime | null | undefined, read: ReadDone, waitMs: number, nowMs: number, longWaitSpent?: boolean) => ReadTime | null;
  readTimesHome: (workspace: string, dir: string) => string | null;
}>;
const limitOf = (entry: ReadTime | null | undefined, nowMs: number, longWaitSpent?: boolean): number => {
  expect(typeof rule.quietReadLimitMs).toBe("function");
  return rule.quietReadLimitMs!(entry, nowMs, longWaitSpent);
};
const after = (entry: ReadTime | null | undefined, read: ReadDone, waitMs: number, nowMs: number, longWaitSpent?: boolean): ReadTime | null => {
  expect(typeof rule.readTimeAfter).toBe("function");
  return rule.readTimeAfter!(entry, read, waitMs, nowMs, longWaitSpent);
};

const NOW = Date.UTC(2026, 11, 17, 8, 0, 0);
const MINUTE = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const answered = (ms: number): ReadDone => ({ ok: true, ms, timedOut: false, refused: false });
const ranOut = (ms: number): ReadDone => ({ ok: false, ms, timedOut: true, refused: false });
const failed = (ms: number, refused = false): ReadDone => ({ ok: false, ms, timedOut: false, refused });

const posix = (path: string): string => path.replace(/\\/g, "/");
const noticesOf = (d: Step): string[] => (d.change_notices ?? []) as string[];
const shown = (d: Step): string => JSON.stringify(d).slice(0, 1500);
const readTimesFile = (dir: string): string => join(dir, "aidlc", ".aidlc-engine", "sessions", "read-times.json");
const readTimesOf = (dir: string): { format: number; repos: Record<string, ReadTime> } | null =>
  existsSync(readTimesFile(dir)) ? JSON.parse(readFileSync(readTimesFile(dir), "utf-8")) : null;

// What a computer keeps after a read of these repositories: the record as the engine writes it.
function remembered(dir: string, entries: Record<string, ReadTime>): void {
  mkdirSync(join(dir, "aidlc", ".aidlc-engine", "sessions"), { recursive: true });
  writeFileSync(readTimesFile(dir), `${JSON.stringify({ format: 1, repos: entries })}\n`);
}

// The person's message in their chat, through the prompt hook as the host runs it.
const says = (dir: string, session: string, words: string): void => {
  const said = hook(dir, personsChat(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words });
  expect(said.status, said.out).toBe(0);
};

// The held look: each fetch with something to pack meets the hook and leaves a mark, then waits six seconds.
interface Held { env: (base: Env) => Env; marks: () => number }
function heldLook(): Held {
  const dir = tempDir("held-look");
  const marks = join(dir, "packed.txt");
  const script = join(dir, "slow-pack.sh");
  writeFileSync(script, `#!/bin/sh\necho packed >> '${posix(marks)}'\nsleep 6\nexec "$@"\n`);
  chmodSync(script, 0o755);
  const config = join(dir, "global-gitconfig");
  const runners = process.env.GIT_CONFIG_GLOBAL;
  writeFileSync(config, `${runners ? `[include]\n\tpath = ${posix(runners)}\n` : ""}[uploadpack]\n\tpackObjectsHook = '${posix(script)}'\n`);
  return {
    env: (base) => ({ ...base, GIT_CONFIG_GLOBAL: config }),
    marks: () => (existsSync(marks) ? readFileSync(marks, "utf-8").split("\n").filter(Boolean).length : 0),
  };
}

// refunds across checkout-api and billing, and ledger in checkout-api: every record is in checkout-api, the plan's
// own repository, so billing is read by nothing but the lead's results check.
const REFUNDS_AND_LEDGER = "# Unit dependencies\n\n```yaml\nunits:\n" +
  "  - name: refunds\n    kind: service\n    repos: [checkout-api, billing]\n    depends_on: []\n" +
  "  - name: ledger\n    kind: service\n    repos: [checkout-api]\n    depends_on: []\n```\n";

// A step under the held look: the step, and how many held fetches it made. Taken as it is: the case meets the
// line on purpose, so the step helper does not look once more.
function heldStep(held: Held, dir: string, chat: Env): { step: Step; held: number } {
  const before = held.marks();
  const step = next(dir, held.env(chat), [], ORCH, { lookAgain: false });
  return { step, held: held.marks() - before };
}

describe("how long a quiet read of the team's repository waits on this computer", () => {
  test("the first read waits five seconds; reading that took R lately gives three times R, at least five and at most thirty seconds; a miss under thirty gives thirty; a miss at thirty gives five seconds for an hour, then thirty; an entry older than thirty days or later than now gives five", () => {
    const at = iso(NOW - MINUTE);
    expect({
      nothing: limitOf(undefined, NOW),
      quick: limitOf({ read_ms: 1_000, at }, NOW),
      slow: limitOf({ read_ms: 4_000, at }, NOW),
      slower: limitOf({ read_ms: 20_000, at }, NOW),
      missedAtFive: limitOf({ missed_ms: 5_000, at }, NOW),
      missedAtEighteen: limitOf({ missed_ms: 18_000, at }, NOW),
      missedAtThirtyWithinTheHour: limitOf({ missed_ms: 30_000, at: iso(NOW - 59 * MINUTE) }, NOW),
      missedAtThirtyAnHourAgo: limitOf({ missed_ms: 30_000, at: iso(NOW - 61 * MINUTE) }, NOW),
      monthOld: limitOf({ read_ms: 6_000, at: iso(NOW - 31 * 24 * 60 * MINUTE) }, NOW),
      fromLater: limitOf({ read_ms: 6_000, at: iso(NOW + MINUTE) }, NOW),
      notANumber: limitOf({ read_ms: -1, at }, NOW),
      noTime: limitOf({ read_ms: 6_000, at: "yesterday" }, NOW),
    }).toEqual({
      nothing: 5_000,
      quick: 5_000,
      slow: 12_000,
      slower: 30_000,
      missedAtFive: 30_000,
      missedAtEighteen: 30_000,
      missedAtThirtyWithinTheHour: 5_000,
      missedAtThirtyAnHourAgo: 30_000,
      monthOld: 5_000,
      fromLater: 5_000,
      notANumber: 5_000,
      noTime: 5_000,
    });
  });

  test("what a read leaves: the slower of its time and what came before it halved, a miss counted whole, a give-up after five seconds counted as a miss, nothing for git's own words under five seconds or a refusal of this .git's write, no entry where it would give five seconds, and the hour kept by a miss inside it", () => {
    const at = iso(NOW - MINUTE);
    const now = iso(NOW);
    expect({
      firstSlowRead: after(undefined, answered(6_000), 30_000, NOW),
      fastComputer: after(undefined, answered(400), 5_000, NOW),
      quickAfterSlow: after({ read_ms: 6_000, at }, answered(10), 18_000, NOW),
      quickAgain: after({ read_ms: 3_000, at }, answered(10), 9_000, NOW),
      quickAfterAMiss: after({ missed_ms: 5_000, at }, answered(10), 30_000, NOW),
      slowAfterAMiss: after({ missed_ms: 5_000, at }, answered(6_000), 30_000, NOW),
      backAfterTheLongestWait: after({ missed_ms: 30_000, at }, answered(10), 5_000, NOW),
      ranOutFirst: after(undefined, ranOut(5_000), 5_000, NOW),
      ranOutAtThirty: after({ missed_ms: 5_000, at }, ranOut(30_000), 30_000, NOW),
      sshGaveUpItself: after({ missed_ms: 5_000, at }, failed(15_000), 30_000, NOW),
      gitsOwnWords: after({ read_ms: 6_000, at }, failed(40), 18_000, NOW),
      thisGitRefused: after({ read_ms: 6_000, at }, failed(9_000, true), 18_000, NOW),
      missInsideTheHour: after({ missed_ms: 30_000, at: iso(NOW - 10 * MINUTE) }, ranOut(5_000), 5_000, NOW),
      missAfterTheHour: after({ missed_ms: 30_000, at: iso(NOW - 61 * MINUTE) }, ranOut(30_000), 30_000, NOW),
    }).toEqual({
      firstSlowRead: { read_ms: 6_000, at: now },
      fastComputer: null,
      quickAfterSlow: { read_ms: 3_000, at: now },
      quickAgain: null,
      quickAfterAMiss: { read_ms: 5_000, at: now },
      slowAfterAMiss: { read_ms: 6_000, at: now },
      backAfterTheLongestWait: null,
      ranOutFirst: { missed_ms: 5_000, at: now },
      ranOutAtThirty: { missed_ms: 30_000, at: now },
      sshGaveUpItself: { missed_ms: 30_000, at: now },
      gitsOwnWords: { read_ms: 6_000, at },
      thisGitRefused: { read_ms: 6_000, at },
      missInsideTheHour: { missed_ms: 30_000, at: iso(NOW - 10 * MINUTE) },
      missAfterTheHour: { missed_ms: 30_000, at: now },
    });
  });

  test("in one step after a read ran out at thirty seconds the others wait five, and their entries stay as they were", () => {
    const at = iso(NOW - MINUTE);
    expect({
      waits: limitOf({ missed_ms: 5_000, at }, NOW, true),
      waitsForAGoodOne: limitOf({ read_ms: 8_000, at }, NOW, true),
      missLeaves: after({ missed_ms: 5_000, at }, ranOut(5_000), 5_000, NOW, true),
      missOfNothingLeaves: after(undefined, ranOut(5_000), 5_000, NOW, true),
      answerStillCounts: after({ missed_ms: 5_000, at }, answered(2_000), 5_000, NOW, true),
    }).toEqual({
      waits: 5_000,
      waitsForAGoodOne: 5_000,
      missLeaves: { missed_ms: 5_000, at },
      missOfNothingLeaves: null,
      answerStillCounts: { read_ms: 5_000, at: iso(NOW) },
    });
  });

  test("the step's workspace keeps the record of a clone it lists, by repos.json (a child, or one mapped outside it with ../billing) or by its work, and of no other folder, and a folder that is no workspace keeps none", () => {
    // Another project of the person's with an engine folder of its own, the workspace inside it, the workspace's
    // billing checkout mapped beside it (repos.json: ../billing), and a folder of the workspace it does not list.
    const outer = tempDir("outer-project");
    mkdirSync(join(outer, "aidlc", ".aidlc-engine", "sessions"), { recursive: true });
    const workspace = join(outer, "workspace");
    mkdirSync(join(workspace, "aidlc", ".aidlc-engine", "sessions"), { recursive: true });
    writeFileSync(join(workspace, "repos.json"), `${JSON.stringify({ repos: [
      { name: "checkout-api", url: "https://git.example.test/org/checkout-api.git" },
      { name: "billing", url: "https://git.example.test/org/billing.git", path: "../billing" },
    ] }, null, 2)}\n`);
    for (const dir of [join(workspace, "checkout-api"), join(outer, "billing"), join(workspace, "notes"), join(outer, "elsewhere")]) mkdirSync(dir);
    // A builder's own workspace keeps no repos.json: its work records the repositories it builds in.
    const { alice } = refundsTaken(undefined, REFUNDS_AND_LEDGER);
    expect(typeof rule.readTimesHome).toBe("function");
    const home = rule.readTimesHome!;
    expect({
      itself: home(workspace, workspace),
      listedChild: home(workspace, join(workspace, "checkout-api")),
      listedOutside: home(workspace, join(outer, "billing")),
      notListed: home(workspace, join(workspace, "notes")),
      anotherProject: home(workspace, outer),
      elsewhere: home(workspace, join(outer, "elsewhere")),
      byItsWork: home(alice, join(alice, "billing")),
      noWorkspace: home(join(outer, "elsewhere"), join(outer, "elsewhere")),
    }).toEqual({
      itself: workspace,
      listedChild: workspace,
      listedOutside: workspace,
      notListed: null,
      anotherProject: null,
      elsewhere: null,
      byItsWork: alice,
      noWorkspace: null,
    });
  });

  test("the lead's board: after a look that ran out of time, the next message's look waits longer and shows the Unit a team took, with no line; the record keeps that repository's read under its key, with no address in it, and git does not see it", () => {
    const held = heldLook();
    const home = oneRepoTeams();
    // bob takes checkout-ui from a clone of his own: news on the lead's board, held by the hook at each look.
    const bob = cloneOf(home.remote, "bob");
    const took = takeIn("web", ["checkout-ui", "--plan", fixtureIntentId8(bob, undefined, "default"), "--from", home.remote], bob);
    expect(took.status, took.out).toBe(0);
    const session = "look-waits-longer-board";
    const chat = personsChat(session);
    const line = `${basename(home.remote)} could not be reached just now, so the board may be behind: it shows what I last read from it.`;
    remembered(home.dir, {});
    says(home.dir, session, "/aidlc");
    const first = heldStep(held, home.dir, chat);
    says(home.dir, session, "carry on");
    const second = heldStep(held, home.dir, chat);
    const kept = readTimesOf(home.dir);
    const raw = existsSync(readTimesFile(home.dir)) ? readFileSync(readTimesFile(home.dir), "utf-8") : "";
    const entry = kept?.repos[repoCopyKey(home.remote)];
    const ignoredBy = git(home.dir, ["check-ignore", "-v", "--no-index", "aidlc/.aidlc-engine/sessions/read-times.json"]).split("\t")[0];
    expect({
      first: { held: first.held > 0, said: noticesOf(first.step).includes(line) },
      second: {
        held: second.held > 0,
        said: noticesOf(second.step).includes(line),
        taken: /- checkout-ui, [^\n]*taken by bob/.test(String(second.step.narration ?? "")),
      },
      // The records' read took the hook's six seconds or more; a quicker read after it in the step leaves it.
      record: { format: kept?.format, readMs: typeof entry?.read_ms === "number" && entry.read_ms >= 6_000, missed: entry?.missed_ms ?? null },
      noAddress: raw !== "" && !raw.includes(posix(home.remote)) && !raw.includes(basename(home.remote)),
      ignoredBy,
      gitStatus: git(home.dir, ["status", "--porcelain", "--", "aidlc/.aidlc-engine"]),
    }, `${shown(first.step)}\n${shown(second.step)}\n${raw}`).toEqual({
      first: { held: true, said: true },
      second: { held: true, said: false, taken: true },
      record: { format: 1, readMs: true, missed: null },
      noAddress: true,
      ignoredBy: "aidlc/.aidlc-engine/.gitignore:1:*",
      gitStatus: "",
    });
  });

  test("in one step a repository that ran out of time is waited for once", () => {
    const held = heldLook();
    // A take of ledger is news in checkout-api's records, and the plan closed is news in its plan, so one step reads
    // checkout-api twice with something to pack.
    const { hosts, home, alice } = refundsTaken(undefined, REFUNDS_AND_LEDGER);
    const bob = teamWorkspace(hosts, "bob");
    inSpace(bob, "teamc");
    const took = run(UNIT, ["take", "ledger", "--plan", home.id8, "--from", hosts["checkout-api"]], bob);
    expect(took.status, took.out).toBe(0);
    const archived = run(UTILITY, ["intent", "archive", HOME_RECORD], home.dir);
    expect(archived.status, archived.out).toBe(0);
    const session = "look-waits-once";
    remembered(alice, {});
    says(alice, session, "/aidlc");
    const step = heldStep(held, alice, personsChat(session));
    expect(step.held, shown(step.step)).toBe(1);
    expect(noticesOf(step.step).some((said) => /^checkout-api could not be read just now \(it did not answer in time\), so news from it may be behind\./.test(said)), shown(step.step)).toBe(true);
  });

  test("a read that runs out after an answer of the same repository in the same step leaves that step's miss, never the hour the answer ended", () => {
    const held = heldLook();
    // The plan closed: news in checkout-api's plan, held by the hook; its records have nothing new, so their read
    // answers first in each step.
    const { hosts, home, alice } = refundsTaken(undefined, REFUNDS_AND_LEDGER);
    const archived = run(UTILITY, ["intent", "archive", HOME_RECORD], home.dir);
    expect(archived.status, archived.out).toBe(0);
    // This computer's read of checkout-api ran out at the longest wait a minute ago: the step waits five seconds.
    const key = repoCopyKey(hosts["checkout-api"]);
    remembered(alice, { [key]: { missed_ms: 30_000, at: iso(Date.now() - MINUTE) } });
    const session = "answer-then-miss";
    says(alice, session, "/aidlc");
    const step = heldStep(held, alice, personsChat(session));
    const entry = readTimesOf(alice)?.repos[key];
    expect({ held: step.held, missed: entry?.missed_ms, readMs: entry?.read_ms }, JSON.stringify(entry)).toEqual({ held: 1, missed: 5_000, readMs: undefined });
  });

  test.skipIf(process.platform === "win32")("the lead's results check: after its read of a pushed Unit's repository ran out of time, the next message's read waits longer and the merge is seen", () => {
    const { hosts, home, alice, record } = refundsTaken(undefined, REFUNDS_AND_LEDGER);
    codeGenerated(alice, record);
    finishBuild(record);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "merge");
    mergeOnHost(hosts.billing, "refunds", "merge");
    // The lead's billing checkout reads its host over ssh through a stand-in of the case's own. Asked for the one
    // command git asks there, the upload-pack of the case's own billing host, it waits six seconds and runs that
    // upload-pack, written in by the case; asked anything else, it notes it and fails. Only the results check reads
    // billing.
    const dir = tempDir("ssh-billing");
    const asked = join(dir, "asked.txt");
    const standIn = join(dir, "slow-ssh.sh");
    const host = posix(hosts.billing);
    writeFileSync(standIn, [
      "#!/bin/sh",
      `echo "$*" >> '${posix(asked)}'`,
      `for last in "$@"; do :; done`,
      `if [ "$last" = "git-upload-pack '${host}'" ]; then`,
      "  sleep 6",
      `  exec git upload-pack '${host}'`,
      "fi",
      "exit 1",
      "",
    ].join("\n"));
    chmodSync(standIn, 0o755);
    git(join(home.dir, "billing"), ["remote", "set-url", "origin", `ssh://127.0.0.1${posix(hosts.billing)}`]);
    remembered(home.dir, {});
    const session = "results-check-waits-longer";
    const chat = { ...personsChat(session), GIT_SSH_COMMAND: standIn, GIT_ALLOW_PROTOCOL: "file:ssh" };
    const line = "billing could not be reached just now, so the board may be behind: it shows what I last read from it.";
    says(home.dir, session, "/aidlc");
    const first = next(home.dir, chat, [], ORCH, { lookAgain: false });
    says(home.dir, session, "carry on");
    const second = next(home.dir, chat, [], ORCH, { lookAgain: false });
    const billingMerged = (d: Step): boolean => noticesOf(d).some((said) => /billing.*Written on the plan\.$/.test(said));
    expect({
      first: noticesOf(first).includes(line),
      second: { said: noticesOf(second).includes(line), merged: billingMerged(second) },
      asked: existsSync(asked) && readFileSync(asked, "utf-8").includes(`git-upload-pack '${host}'`),
    }, `${shown(first)}\n${shown(second)}`).toEqual({ first: true, second: { said: false, merged: true }, asked: true });
  });

  test("the results check's read is waited for by what the record says of its repository, and a read in a code clone writes the workspace's record and nothing in the clone", () => {
    const { hosts, home, alice, record } = refundsTaken(undefined, REFUNDS_AND_LEDGER);
    codeGenerated(alice, record);
    finishBuild(record);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    // This computer's read of billing ran out of time a minute ago at five seconds; only the results check reads it.
    const key = repoCopyKey(hosts.billing);
    remembered(home.dir, { [key]: { missed_ms: 5_000, at: iso(Date.now() - MINUTE) } });
    next(home.dir, { ...ENV, AIDLC_SESSION_OVERRIDE: "results-check-record" });
    const entry = readTimesOf(home.dir)?.repos[key];
    expect({
      waited: typeof entry?.read_ms === "number" && entry.read_ms >= 5_000 && entry.missed_ms === undefined,
      inTheClone: existsSync(join(home.dir, "billing", "aidlc")),
    }, JSON.stringify(entry)).toEqual({ waited: true, inTheClone: false });
  });

  test("a record that is not JSON, is from a newer release, or is a folder leaves the step as with nothing remembered: the same words, and a newer one is not written over", () => {
    const held = heldLook();
    const { hosts, home, alice } = refundsTaken(undefined, REFUNDS_AND_LEDGER);
    const bob = teamWorkspace(hosts, "bob");
    inSpace(bob, "teamc");
    const took = run(UNIT, ["take", "ledger", "--plan", home.id8, "--from", hosts["checkout-api"]], bob);
    expect(took.status, took.out).toBe(0);
    // The plan closed: news in its plan for both builds, held by the hook at each look.
    const archived = run(UTILITY, ["intent", "archive", HOME_RECORD], home.dir);
    expect(archived.status, archived.out).toBe(0);
    const isLine = (said: string): boolean =>
      /^.+ could not be read just now \(it did not answer in time\), so news from (it|them) may be behind\./.test(said);
    for (const dir of [alice, bob]) mkdirSync(join(dir, "aidlc", ".aidlc-engine", "sessions"), { recursive: true });
    const newer = `${JSON.stringify({ format: 2, repos: {}, kept: "by a newer release" })}\n`;
    const said: Record<string, boolean> = {};
    for (const [name, dir, lay] of [
      ["notJson", alice, () => writeFileSync(readTimesFile(alice), "{ not json")],
      ["newer", alice, () => writeFileSync(readTimesFile(alice), newer)],
      ["folder", bob, () => mkdirSync(readTimesFile(bob))],
    ] as const) {
      lay();
      const session = `bad-record-${name}`;
      says(dir, session, "/aidlc");
      said[name] = noticesOf(heldStep(held, dir, personsChat(session)).step).some(isLine);
    }
    expect({ said, newerKept: readFileSync(readTimesFile(alice), "utf-8") === newer }).toEqual({
      said: { notJson: true, newer: true, folder: true },
      newerKept: true,
    });
  });

  test("a read-only probe of the engine makes no look, so it writes no record", () => {
    const held = heldLook();
    const { home, alice } = refundsTaken();
    const archived = run(UTILITY, ["intent", "archive", HOME_RECORD], home.dir);
    expect(archived.status, archived.out).toBe(0);
    const probed = run(ORCH, ["next"], alice, held.env({ ...ENV, AIDLC_STOP_HOOK_PROBE: "1" }));
    expect({ record: existsSync(readTimesFile(alice)), held: held.marks() }, probed.out.slice(0, 600)).toEqual({ record: false, held: 0 });
  });
});
