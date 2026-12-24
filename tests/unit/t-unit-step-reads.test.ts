// covers: function:planAtCopy, function:lookAt, function:unitsWalkedWithoutClaim, function:hasAnyUnitClaimRefs, function:keptTextAtCommit, function:committedTreeModes
//
// One step asks git once for what it already read: at a lead's project whose plan is shared, a step reads the
// plan's text and a Unit record's text at a commit, and a folder's ssh setting, once in a command, so it starts
// far fewer git processes, counted from git's own trace (git for Windows writes it too). A read that failed is
// asked again, a copy read by its name is read where it is now, and a folder's ssh setting is read again once its
// branch moves. While the lead builds a Unit here beside a team's, a step reads each claim record at a commit once in
// a command, a claim whose copy moves is read at its new commit, and whether any claim is here takes one listing.
// A Unit's source claims read again at the same commits ask git for each commit's file list once in a command, a
// repository that gets a new commit is listed at that commit, and a file list git could not give is asked again.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hasAnyUnitClaimRefs, readUnitSourceManifest } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { activeIntentUuid } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import { CHECKOUT_STEPS, lookAt, planAtCopy } from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { unitsWalkedWithoutClaim } from "../../dist/claude/.claude/tools/aidlc-unit-holders.ts";
import { copyOf } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { cleanupTeamBuild, codeGenerated, codeHost, ENV, git, inSpace, makeHome, next, planRefOf, refundsTaken, run, STATE, teamWorkspace, tempDir, UNIT } from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTeamBuild);

// Three Units over the work's two repositories: refunds in both, ledger in billing, reporting after refunds.
const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
  "  - name: refunds\n    kind: service\n    repos: [checkout-api, billing]\n    depends_on: []\n" +
  "  - name: ledger\n    kind: service\n    repos: [billing]\n    depends_on: []\n" +
  "  - name: reporting\n    kind: service\n    repos: [checkout-api]\n    depends_on: [refunds]\n```\n";

// The git processes one lead's step may start in this fixture: the step's count with each thing read once in a
// command, and room for a new read or two; the step that asks again for what it read is far above it.
const ALLOWED = 180;

// What one lead's step may ask git for each kept read: the step runs two engine processes, and each keeps its own.
const KEPT: Array<{ what: string; is: (call: string) => boolean; max: number; why: string }> = [
  { what: "the plan's text at a commit", is: (call) => /^show [0-9a-f]{40}:plan\.json --$/.test(call), max: 2, why: "one for each engine process of the step" },
  { what: "a Unit record's text at a commit", is: (call) => /^show [0-9a-f]{40}:unit\.json --$/.test(call), max: 2, why: "one for each engine process of the step" },
  { what: "the ssh setting", is: (call) => call === "config --get core.sshCommand", max: 1, why: "the step's quiet calls run in one folder" },
];

// The git processes one lead's step may start while the lead builds a Unit here beside a team's: the step's count
// with each claim record read once in a command, and room for a new read or two.
const ALLOWED_BUILDING = 240;

// A claim record's text at a commit, as the claim registry or the Unit tool asks git for it.
const RECORD = /^show [0-9a-f]{40}:unit\.json( --)?$/;

// Set, they name the ssh program themselves, and quietEnv reads no setting.
const SSH_NAMED = ["GIT_SSH", "GIT_SSH_COMMAND"];

// A file for git's trace, in the forward slashes git for Windows reads.
function traceFile(): string {
  return join(tempDir("trace"), "trace2.json").replaceAll("\\", "/");
}

// Each git process AI-DLC started, by its words, from git's own trace: a start line whose session id has no slash
// (git's own helpers, a fetch's upload-pack say, carry their parent's id and a slash).
function ownGitCalls(trace: string): string[] {
  if (!existsSync(trace)) return [];
  return readFileSync(trace, "utf-8").split("\n").filter((line) => line.includes('"event":"start"'))
    .map((line) => JSON.parse(line) as { sid: string; argv: string[] })
    .filter((event) => !event.sid.includes("/"))
    .map((event) => event.argv.slice(1).join(" "));
}

// The calls made more than once, most first.
function repeatsOf(calls: string[]): string {
  const counted = new Map<string, number>();
  for (const call of calls) counted.set(call, (counted.get(call) ?? 0) + 1);
  return [...counted].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1]).map(([call, n]) => `${n}x git ${call}`).join("; ") || "none";
}

// The git processes `read` starts in this process, by their words, with `drop` out of the env meanwhile.
function gitCallsOf(read: () => void, drop: string[] = []): string[] {
  const trace = traceFile();
  const before = Object.fromEntries(["GIT_TRACE2_EVENT", ...drop].map((name) => [name, process.env[name]]));
  for (const name of drop) delete process.env[name];
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    read();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  return ownGitCalls(trace);
}

const sshReads = (calls: string[]): string[] => calls.filter((call) => call === "config --get core.sshCommand");

// The lead's project of a refundsTaken of its own and its copy of the shared plan, by the copy's name and its commit.
function leadsCopy() {
  const taken = refundsTaken(undefined, UNITS);
  const copy = copyOf(taken.hosts["checkout-api"], planRefOf(taken.home.id8));
  return { ...taken, copy, tip: git(taken.home.dir, ["rev-parse", copy]) };
}

// The lead keeps refunds to build here (assign --here) and shares the plan, alice takes ledger, and the lead's step
// names refunds' first stage, which the agent starts: the lead's project works a Unit of its own beside a team's,
// with two claim records here, the lead's own and its copy of alice's.
function leadBuildsHere() {
  const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") };
  const home = makeHome({ repos: hosts, dependencies: UNITS });
  const must = (tool: string, args: string[], dir = home.dir): void => {
    const ran = run(tool, args, dir);
    expect(ran.status, ran.out).toBe(0);
  };
  must(STATE, ["set-unit-ownership", "team"]);
  git(home.dir, ["add", "-A"]);
  git(home.dir, ["commit", "-q", "-m", "teams"]);
  git(home.dir, ["push", "-q", "origin", "main"]);
  must(UNIT, ["assign", "--here", "refunds"]);
  must(UNIT, ["share", "--plan"]);
  const registry = JSON.parse(readFileSync(join(home.dir, "aidlc", "spaces", "default", "intents", "intents.json"), "utf-8")) as Array<{ uuid: string }>;
  const id8 = registry[0].uuid.replace(/-/g, "").slice(-8);
  const alice = teamWorkspace(hosts, "alice");
  inSpace(alice, "payments");
  must(UNIT, ["take", "ledger", "--plan", id8, "--from", hosts["checkout-api"]], alice);
  const step = next(home.dir);
  expect(step.unit, JSON.stringify(step).slice(0, 600)).toBe("refunds");
  must(STATE, ["unit", "start", "--stage", String(step.stage), "--unit", "refunds"]);
  return { hosts, home, alice };
}

describe("a lead's step at a shared plan", () => {
  test("a lead's step at a shared plan does not ask git again for what it already read", () => {
    const { home } = refundsTaken(undefined, UNITS);
    // The first step of the chat looks at the teams' news; the next one is the plain step counted here.
    next(home.dir);
    const trace = traceFile();
    const env: NodeJS.ProcessEnv = { ...ENV, GIT_TRACE2_EVENT: trace };
    for (const name of SSH_NAMED) delete env[name];
    const started = Date.now();
    next(home.dir, env);
    const ms = Date.now() - started;
    const calls = ownGitCalls(trace);
    const asked = KEPT.map((kept) => ({ ...kept, n: calls.filter(kept.is).length }));
    console.log(`a lead's step at a shared plan: ${calls.length} git processes in ${ms} ms`);
    expect(calls.length, `A lead's step at a shared plan started ${calls.length} git processes; ${ALLOWED} are allowed. ` +
      "Counted from git's own trace: every git process AI-DLC started in that one step, git's own helpers left out. " +
      `Read once in a command, and asked here: the plan's text at a commit ${asked[0].n}x, a Unit record's text at a ` +
      `commit ${asked[1].n}x, the ssh setting ${asked[2].n}x. Asked again on purpose (a ref by its name, a listing a ` +
      `fetch can move) and every other repeat: ${repeatsOf(calls)}.`).toBeLessThanOrEqual(ALLOWED);
    for (const kept of asked) {
      expect(kept.n, `A lead's step at a shared plan asked git for ${kept.what} ${kept.n} times; it is read once in a ` +
        `command, so it may be asked ${kept.max === 1 ? "once" : `${kept.max} times`} (${kept.why}).`).toBeLessThanOrEqual(kept.max);
    }
  });
});

describe("what one command keeps", () => {
  test("the plan read twice at one commit in one command asks git once", () => {
    const { home, copy, tip } = leadsCopy();
    const first = gitCallsOf(() => expect(planAtCopy(home.dir, copy, { commit: tip }).kind).toBe("read"));
    const again = gitCallsOf(() => expect(planAtCopy(home.dir, copy, { commit: tip }).kind).toBe("read"));
    expect(first.filter((call) => call.startsWith("show "))).toHaveLength(1);
    expect(again, again.join("\n")).toEqual([]);
  });

  test("a folder's ssh setting is asked once in a command", () => {
    const { hosts, home } = leadsCopy();
    const refs = [planRefOf(home.id8)];
    const look = (): void => expect(lookAt(home.dir, hosts["checkout-api"], refs).ok).toBe(true);
    const first = gitCallsOf(look, SSH_NAMED);
    const again = gitCallsOf(look, SSH_NAMED);
    expect(sshReads(first)).toHaveLength(1);
    expect(sshReads(again), again.join("\n")).toEqual([]);
  });

  test("a folder's ssh setting is asked again after its branch moves in the same command", () => {
    const { hosts, home } = leadsCopy();
    const refs = [planRefOf(home.id8)];
    const look = (): void => expect(lookAt(home.dir, hosts["checkout-api"], refs).ok).toBe(true);
    expect(sshReads(gitCallsOf(look, SSH_NAMED))).toHaveLength(1);
    git(home.dir, ["branch", "aside"]);
    expect(CHECKOUT_STEPS.switch.run(home.dir, "aside").ok).toBe(true);
    const after = gitCallsOf(look, SSH_NAMED);
    expect(sshReads(after), after.join("\n")).toHaveLength(1);
  });

  test("a plan that could not be read at a commit is read once the commit arrives in the same command", () => {
    const { hosts, alice, home, tip } = leadsCopy();
    const host = hosts["checkout-api"];
    // A new commit of the plan on its host, under a ref of its own, that alice's workspace does not have yet.
    const newer = git(host, ["-c", "user.name=lead", "-c", "user.email=lead@example.test", "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "the plan, again"]);
    git(host, ["update-ref", "refs/test/plan-next", newer]);
    const copy = copyOf(host, planRefOf(home.id8));
    expect(planAtCopy(alice, copy, { commit: newer }).kind).toBe("unreadable");
    git(alice, ["fetch", "-q", host, "refs/test/plan-next"]);
    const read = planAtCopy(alice, copy, { commit: newer });
    expect(read.kind).toBe("read");
    expect(read.kind === "read" ? read.oid : "").toBe(newer);
  });

  test("a plan read by its copy's name follows the copy when it moves in the same command", () => {
    const { home, copy, tip } = leadsCopy();
    const before = planAtCopy(home.dir, copy);
    expect(before.kind === "read" ? before.oid : "").toBe(tip);
    const moved = git(home.dir, ["commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "the plan, moved"]);
    git(home.dir, ["update-ref", copy, moved]);
    const after = planAtCopy(home.dir, copy);
    expect(after.kind === "read" ? after.oid : "").toBe(moved);
  });
});

describe("a lead's step while the lead builds a Unit here", () => {
  test("a lead's step while the lead builds a Unit here beside a team's reads each claim record once", () => {
    const { home } = leadBuildsHere();
    const trace = traceFile();
    const env: NodeJS.ProcessEnv = { ...ENV, GIT_TRACE2_EVENT: trace };
    for (const name of SSH_NAMED) delete env[name];
    const started = Date.now();
    next(home.dir, env);
    const ms = Date.now() - started;
    const calls = ownGitCalls(trace);
    const records = calls.filter((call) => RECORD.test(call)).length;
    console.log(`a lead's step while the lead builds a Unit here: ${calls.length} git processes in ${ms} ms`);
    expect(records, `A lead's step while the lead builds a Unit here asked git for a claim record's text at a commit ` +
      `${records} times; each of the two records here is read once in a command, so it may be asked 4 times (each ` +
      "record once in each engine process of the step).").toBeLessThanOrEqual(4);
    expect(calls.length, `A lead's step while the lead builds a Unit here started ${calls.length} git processes; ` +
      `${ALLOWED_BUILDING} are allowed. Counted from git's own trace: every git process AI-DLC started in that one ` +
      `step, git's own helpers left out. A claim record's text at a commit, read once in a command, was asked ` +
      `${records}x. Every repeat: ${repeatsOf(calls)}.`).toBeLessThanOrEqual(ALLOWED_BUILDING);
  });
});

describe("what one command keeps of the claims", () => {
  const records = (calls: string[]): string[] => calls.filter((call) => RECORD.test(call));

  test("a Unit's claim records read twice in one command ask git once", () => {
    const { home } = leadBuildsHere();
    const first = gitCallsOf(() => unitsWalkedWithoutClaim(home.dir));
    const again = gitCallsOf(() => unitsWalkedWithoutClaim(home.dir));
    expect(records(first), first.join("\n")).toHaveLength(2);
    expect(records(again), again.join("\n")).toEqual([]);
  });

  test("a claim record whose copy moves to a new commit is read at that commit in the same command", () => {
    const { home } = leadBuildsHere();
    gitCallsOf(() => unitsWalkedWithoutClaim(home.dir));
    const ref = git(home.dir, ["for-each-ref", "--format=%(refname)", "refs/aidlc/home/"]).split("\n").find((name) => name.endsWith("/claims/ledger"));
    expect(ref, "the lead's copy of alice's claim").toBeDefined();
    const tip = git(home.dir, ["rev-parse", ref!]);
    const moved = git(home.dir, ["commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "the claim, moved"]);
    git(home.dir, ["update-ref", ref!, moved]);
    const after = gitCallsOf(() => unitsWalkedWithoutClaim(home.dir));
    expect(after.filter((call) => call.startsWith(`show ${moved}:`)), after.join("\n")).toHaveLength(1);
  });

  test("whether any claim is here takes one listing of git", () => {
    const { home } = leadBuildsHere();
    let found = false;
    const calls = gitCallsOf(() => {
      found = hasAnyUnitClaimRefs(home.dir);
    });
    expect(found).toBe(true);
    expect(calls, calls.join("\n")).toHaveLength(1);
    expect(calls[0]).toStartWith("for-each-ref ");
  });

  test("a folder that is no repository, and a repository with no work, have no claims", () => {
    const { home } = leadBuildsHere();
    // A folder that is no repository, holding the work's record, and a plain repository with no work.
    const plain = tempDir("no-repository");
    cpSync(join(home.dir, "aidlc"), join(plain, "aidlc"), { recursive: true });
    // The copy still names the work, so the answer comes from the listing, not from a missing intent.
    expect(activeIntentUuid(plain)).not.toBeNull();
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    // git looks for a repository no higher than the folder itself, so a temp folder inside one cannot answer.
    process.env.GIT_CEILING_DIRECTORIES = dirname(plain).replaceAll("\\", "/");
    try {
      expect(hasAnyUnitClaimRefs(plain)).toBe(false);
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    }
    const empty = tempDir("no-work");
    git(empty, ["init", "-q"]);
    expect(hasAnyUnitClaimRefs(empty)).toBe(false);
  });
});

describe("what one command keeps of a commit's file list", () => {
  // A commit's whole file list, as the check of a Unit's source claims asks git for it, and the commit it names.
  const FILE_LIST = / ls-tree -r -t -z --full-tree ([0-9a-f]{40}|[0-9a-f]{64})$/;
  const HEAD_ASKED = / rev-parse --verify HEAD\^\{commit\}$/;
  const listedByCommit = (calls: string[]): Map<string, number> => {
    const listed = new Map<string, number>();
    for (const call of calls) {
      const commit = FILE_LIST.exec(call)?.[1];
      if (commit !== undefined) listed.set(commit, (listed.get(commit) ?? 0) + 1);
    }
    return listed;
  };

  // alice's Code Generation of refunds: a file in each of the work's two repositories, and the manifest naming both.
  function refundsBuilt() {
    const taken = refundsTaken(undefined, UNITS);
    codeGenerated(taken.alice, taken.record);
    const read = () => readUnitSourceManifest(taken.alice, "code-generation", "refunds");
    return { ...taken, read };
  }

  test("a Unit's source claims read twice at the same commits in one command ask git for each commit's file list once", () => {
    const { read } = refundsBuilt();
    let first: ReturnType<typeof read> | undefined;
    let again: ReturnType<typeof read> | undefined;
    // Several checks of one step read the same Unit's claims, each on its own.
    const calls = gitCallsOf(() => {
      first = read();
      again = read();
    });
    expect(first?.ok, JSON.stringify(first)).toBe(true);
    expect(again).toEqual(first);
    // Where each repository's HEAD is now is still asked at each read.
    expect(calls.filter((call) => HEAD_ASKED.test(call)), calls.join("\n")).toHaveLength(4);
    const listed = listedByCommit(calls);
    expect([...listed.keys()], calls.join("\n")).toHaveLength(2);
    expect([...listed].map(([commit, n]) => `${commit} ${n}x`), "Each commit's file list, by how many times one " +
      `command asked git for it; a commit's files never change, so each is asked once. Every repeat: ${repeatsOf(calls)}.`)
      .toEqual([...listed.keys()].map((commit) => `${commit} 1x`));
  });

  test("a repository that gets a new commit is listed at that commit in the same command", () => {
    const { alice, read } = refundsBuilt();
    expect(read().ok).toBe(true);
    const repo = join(alice, "checkout-api");
    writeFileSync(join(repo, "notes.txt"), "a note\n");
    git(repo, ["add", "notes.txt"]);
    git(repo, ["-c", "user.name=alice", "-c", "user.email=alice@example.test", "commit", "-q", "-m", "a note"]);
    const moved = git(repo, ["rev-parse", "HEAD"]);
    let after: ReturnType<typeof read> | undefined;
    const calls = gitCallsOf(() => {
      after = read();
    });
    expect(after?.ok, JSON.stringify(after)).toBe(true);
    expect(listedByCommit(calls).get(moved), calls.join("\n")).toBe(1);
  });

  test("a file list git could not give is asked for again in the same command", () => {
    const { alice, read } = refundsBuilt();
    const repo = join(alice, "checkout-api");
    const head = git(repo, ["rev-parse", "HEAD"]);
    const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
    // The commit's top folder, as git keeps it in this clone, put aside: git can name the commit but not list it.
    const object = join(repo, ".git", "objects", tree.slice(0, 2), tree.slice(2));
    expect(existsSync(object), object).toBe(true);
    renameSync(object, `${object}.aside`);
    const refused = read();
    expect(refused.ok, JSON.stringify(refused)).toBe(false);
    expect(refused.ok ? "" : refused.reason).toContain("Git could not verify HEAD membership");
    renameSync(`${object}.aside`, object);
    let after: ReturnType<typeof read> | undefined;
    const calls = gitCallsOf(() => {
      after = read();
    });
    expect(after?.ok, JSON.stringify(after)).toBe(true);
    expect(listedByCommit(calls).get(head), calls.join("\n")).toBe(1);
  });
});
