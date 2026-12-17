// covers: function:planAtCopy, function:lookAt
//
// One step asks git once for what it already read: at a lead's project whose plan is shared, a step reads the
// plan's text and a Unit record's text at a commit, and a folder's ssh setting, once in a command, so it starts
// far fewer git processes, counted from git's own trace (git for Windows writes it too). A read that failed is
// asked again, a copy read by its name is read where it is now, and a folder's ssh setting is read again once its
// branch moves.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECKOUT_STEPS, lookAt, planAtCopy } from "../../dist/claude/.claude/tools/aidlc-unit.ts";
import { copyOf } from "../../dist/claude/.claude/tools/aidlc-unit-teams.ts";
import { cleanupTeamBuild, ENV, git, next, planRefOf, refundsTaken, tempDir } from "../harness/team-build.ts";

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
