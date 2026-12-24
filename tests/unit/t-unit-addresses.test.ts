// covers: function:gitAddressKey, function:withoutCredentials, function:workspaceHomeLocation, function:sameGitAddress, function:checkTeamResults, subcommand:aidlc-unit:push
//
// One identity for a git address and the person's own git setup, for teams
// building Units as work of their own (#2410). A user and token in an origin
// URL are never recorded or printed; two clones that spell the home's address
// differently are one home; the git AI-DLC runs on a step nobody typed never
// opens a sign-in window, and uses each code repo's own ssh setup; the merge
// check looks at and fetches only the branch a Unit merges into and, while the Unit is not merged
// there, the Unit's own branch; a push goes to the remote
// git would push to, and only the person names one when git cannot.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AIDLC_SRC, seededStateFile } from "../harness/fixtures.ts";
import {
  cleanupTeamBuild,
  cloneOf,
  codeGenerated,
  ENV,
  finishBuild,
  git,
  HOME_RECORD,
  makeHome,
  next,
  ORCH,
  recordAt,
  refundsTakenInClone,
  run,
  STATE,
  tempDir,
  UNIT,
  commitMessageFile,
  sharePlan,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

// A claim's result, as the tests read it.
type SentResult = { repos: Array<{ repo: string; base: string; heads: string[] }> };

const servers: Array<{ kill: () => void }> = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()!.kill();
  cleanupTeamBuild();
});

const TOKEN = "ghp_r2SecretToken";

describe("addresses", () => {
  test("every spelling of one repo's address is one key, and a recorded address never carries a user or token", async () => {
    const { gitAddressKey } = await import("../../dist/claude/.claude/tools/aidlc-workspace-repos.ts");
    const { withoutCredentials } = await import("../../dist/claude/.claude/tools/aidlc-workspace-manifest.ts");
    const one = [
      "git@example.test:org/ws.git",
      "ssh://git@example.test/org/ws",
      "ssh://git@Example.TEST:22/org/ws.git",
      "https://example.test/org/ws.git",
      `https://lead:${TOKEN}@example.test/org/ws/`,
    ];
    expect(new Set(one.map((address) => gitAddressKey(address)))).toEqual(new Set(["example.test/org/ws"]));
    expect(gitAddressKey("https://example.test/org/other.git")).not.toBe(gitAddressKey(one[0]));
    expect(gitAddressKey("/srv/git/ws.git")).toBe(gitAddressKey("file:///srv/git/ws"));
    expect(withoutCredentials(`https://lead:${TOKEN}@example.test/org/ws.git`)).toBe("https://example.test/org/ws.git");
    expect(withoutCredentials("git@example.test:org/ws.git")).toBe("git@example.test:org/ws.git");
    // Over ssh the user is part of the address, not a secret.
    expect(withoutCredentials("ssh://git@example.test/org/ws.git")).toBe("ssh://git@example.test/org/ws.git");
    expect(withoutCredentials(`http://lead:${TOKEN}@example.test/org/ws.git`)).toBe("http://example.test/org/ws.git");
  });

  test("an origin with a token in it: teams are chosen and repos.json is written, and neither the record nor the file holds the token", () => {
    const home = makeHome();
    git(home.dir, ["remote", "set-url", "origin", `https://lead:${TOKEN}@example.test/org/ws.git`]);
    // The code repo's origin carries the token too: the home is the plan's repository, the work's first.
    git(join(home.dir, "app"), ["remote", "set-url", "origin", `https://lead:${TOKEN}@example.test/org/app.git`]);
    const teams = run(STATE, ["set-unit-ownership", "team"], home.dir);
    expect(teams.status, teams.out).toBe(0);
    expect(readFileSync(seededStateFile(home.dir), "utf-8")).toContain("- **Home Location**: https://example.test/org/app.git");
    const record = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    const audit = readdirSync(join(record, "audit")).map((shard) => readFileSync(join(record, "audit", shard), "utf-8")).join("\n");
    expect(audit).not.toContain(TOKEN);
    expect(readFileSync(seededStateFile(home.dir), "utf-8")).not.toContain(TOKEN);
    // repos.json is written from what is here.
    rmSync(join(home.dir, "repos.json"));
    const written = run(join(AIDLC_SRC, "tools", "aidlc-workspace-sync.ts"), ["--write-manifest"], home.dir);
    expect(written.status, written.out).toBe(0);
    const manifest = readFileSync(join(home.dir, "aidlc", "repos.json"), "utf-8");
    expect(manifest).toContain("https://example.test/org/app.git");
    expect(manifest).not.toContain(TOKEN);
  });

  test("a teammate whose clone spells the home's address another way is at the home, not in a copy of it", () => {
    const home = makeHome();
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    sharePlan(home);
    const alice = cloneOf(`file://${home.remote}`, "alice");
    expect(git(alice, ["remote", "get-url", "origin"])).toBe(`file://${home.remote}`);
    const take = next(alice);
    expect(take.ask_type, JSON.stringify(take)).toBe("unit-take");
    expect(String(take.question)).not.toContain("its home is");
    expect((take.choices as Array<{ label: string }>).map((choice) => choice.label)).toContain("Carry on fixture here, as the lead");
  });
});

// A git host stand-in that wants a sign-in for everything: git then asks its
// credential helpers and an askpass program, never anything else. Each request
// is noted in `asked`.
async function signInHost(asked: string): Promise<string> {
  const child = spawn(process.execPath, ["-e", `
    const server = Bun.serve({ port: 0, fetch: () => {
      require("node:fs").appendFileSync(${JSON.stringify(asked)}, "asked\\n");
      return new Response("sign in", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="host"' } });
    } });
    console.log(server.port);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  servers.push({ kill: () => child.kill() });
  const port = await new Promise<string>((resolve) => child.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString().trim())));
  return `http://127.0.0.1:${port}/org/ws.git`;
}

describe("the person's own git, on steps nobody typed", () => {
  test("a home whose records' repository wants a sign-in: the step opens no sign-in window, comes back, and says once that it could not reach it", async () => {
    const home = makeHome();
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const plan = sharePlan(home);
    // The work's records are in app, where the plan is: the lead's git now reaches it at a host that wants a sign-in.
    const asked = join(tempDir("sign-in-host"), "asked.txt");
    git(home.dir, ["config", `url.${await signInHost(asked)}.insteadOf`, plan.hosts.app]);
    const marker = join(tempDir("askpass"), "asked");
    const askpass = join(tempDir("askpass-bin"), "askpass.sh");
    writeFileSync(askpass, `#!/bin/sh\necho asked >> '${marker}'\necho nobody\n`);
    chmodSync(askpass, 0o755);
    const step = next(home.dir, { ...ENV, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, GIT_ALLOW_PROTOCOL: "file:http" }, [], ORCH, { lookAgain: false });
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(existsSync(asked)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(((step.change_notices ?? []) as string[]).filter((line) => line.includes("could not be reached"))).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("the merge check fetches each code repo with that repo's own ssh setup, and only the branch the Unit merges into and the Unit's own branch", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    // An ssh stand-in that notes who called it and runs git's command here.
    const bin = tempDir("ssh-bin");
    const log = join(bin, "calls.log");
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\ntag=$1; shift\necho "$tag $*" >> '${log}'\nfor last; do :; done\nexec sh -c "$last"\n`);
    chmodSync(join(bin, "ssh"), 0o755);
    git(home.dir, ["config", "core.sshCommand", `${join(bin, "ssh")} workspace`]);
    const billing = join(home.dir, "billing");
    git(billing, ["config", "core.sshCommand", `${join(bin, "ssh")} billing`]);
    // On the loopback's port 9, where nothing listens: an ssh that is not the stand-in is refused there.
    git(billing, ["remote", "set-url", "origin", `ssh://127.0.0.1:9${hosts.billing}`]);
    const trace = join(tempDir("trace"), "trace2.json");
    const env: NodeJS.ProcessEnv = { ...ENV, GIT_TRACE2_EVENT: trace, GIT_ALLOW_PROTOCOL: "file:ssh" };
    delete env.GIT_SSH_COMMAND;
    delete env.GIT_SSH;
    next(home.dir, env);
    const calls = readFileSync(log, "utf-8").trim().split("\n");
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((line) => line.startsWith("billing -o BatchMode=yes -o ConnectTimeout=15 "))).toBe(true);
    // Each look at a code repo (an ls-remote, and a fetch only when it moved) names only that branch, or,
    // while the Unit is not merged there, the Unit's own branch (a review fix on it is read).
    const looks = readFileSync(trace, "utf-8").split("\n").filter((line) => line.includes('"event":"start"'))
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
      .filter((argv) => (argv.includes("fetch") || argv.includes("ls-remote")) && argv.includes("origin") && !argv.some((arg) => arg.includes("claim")));
    expect(looks.length).toBeGreaterThan(0);
    for (const argv of looks) expect(["main", "refs/heads/refunds", "+refs/heads/refunds:refs/remotes/origin/refunds"]).toContain(argv.at(-1) ?? "");
    expect(looks.some((argv) => argv.at(-1) === "main")).toBe(true);
  });
});

describe("the push goes where git would push it", () => {
  test("a repo with two remotes and none set for pushing: the push offers each, and the pick is where it goes", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    finishBuild(record);
    const billing = join(alice, "billing");
    git(billing, ["remote", "rename", "origin", "team"]);
    const fork = tempDir("billing-fork");
    git(fork, ["init", "-q", "--bare", "-b", "main"]);
    git(billing, ["remote", "add", "fork", fork]);
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-push");
    const choices = ask.choices as Array<{ label: string; command?: string }>;
    expect(choices.map((choice) => choice.label)).toEqual(["Push to fork", "Push to team", "Not now"]);
    const team = choices.find((choice) => choice.label === "Push to team")!.command!;
    expect(team).toEndWith(`aidlc-unit.ts push --remote billing=team --commit-message-file ${commitMessageFile(record)}`);
    const picked = run(UNIT, ["push", "--remote", "billing=team"], alice);
    expect(picked.status, picked.out).toBe(0);
    expect(git(hosts.billing, ["ls-tree", "-r", "--name-only", "refunds"]).split("\n")).toContain("lib/refund.ts");
    expect(spawnSync("git", ["rev-parse", "--verify", "refs/heads/refunds"], { cwd: fork }).status).not.toBe(0);
    expect(recordAt(home, "refunds")?.json?.result).toBeDefined();
  });

  // Two remotes, none set for pushing, and the push remote git has for the branch the person named.
  function namedBranchWithItsPushRemote(): { hosts: Record<string, string>; alice: string; record: string; fork: string } {
    const { hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    finishBuild(record);
    const billing = join(alice, "billing");
    git(billing, ["remote", "rename", "origin", "team"]);
    const fork = tempDir("billing-fork");
    git(fork, ["init", "-q", "--bare", "-b", "main"]);
    git(billing, ["remote", "add", "fork", fork]);
    git(billing, ["config", "branch.feature/refunds.pushRemote", "fork"]);
    return { hosts, alice, record, fork };
  }

  test("the branch the person named for the push: git's push remote for that branch is where it goes", () => {
    const { alice, fork } = namedBranchWithItsPushRemote();
    const pushed = run(UNIT, ["push", "--branch", "feature/refunds"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(git(fork, ["ls-tree", "-r", "--name-only", "feature/refunds"]).split("\n")).toContain("lib/refund.ts");
  });

  test("the push question for a branch the person named asks no remote when git has one for that branch", () => {
    const { alice, record } = namedBranchWithItsPushRemote();
    const statePath = join(record, "aidlc-state.md");
    const state = readFileSync(statePath, "utf-8");
    expect(state).toContain("## Runtime State\n");
    writeFileSync(statePath, state.replace("## Runtime State\n", "## Runtime State\n- **Unit Branch**: feature/refunds\n"));
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-push");
    const labels = (ask.choices as Array<{ label: string }>).map((choice) => choice.label);
    expect(labels, JSON.stringify(ask)).toEqual(["Push", "Not now"]);
  });

  test("a push remote that is a fork: the Unit's branch starts from the repo's own main, not the fork's older one", () => {
    const { hosts, home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    finishBuild(record);
    const fork = join(tempDir("api-fork"), "fork.git");
    git(tempDir("api-fork-parent"), ["clone", "-q", "--bare", hosts["checkout-api"], fork]);
    // The repo's own main moves on after the fork was made.
    const mover = join(tempDir("api-mover"), "repo");
    git(tempDir("api-mover-parent"), ["clone", "-q", hosts["checkout-api"], mover]);
    git(mover, ["config", "user.name", "teammate"]);
    git(mover, ["config", "user.email", "teammate@example.test"]);
    writeFileSync(join(mover, "later.md"), "Merged after the fork was made.\n");
    git(mover, ["add", "-A"]);
    git(mover, ["commit", "-q", "-m", "later"]);
    git(mover, ["push", "-q", "origin", "main"]);
    const moved = git(mover, ["rev-parse", "HEAD"]);
    const api = join(alice, "checkout-api");
    git(api, ["remote", "add", "fork", fork]);
    git(api, ["config", "remote.pushDefault", "fork"]);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    expect(spawnSync("git", ["merge-base", "--is-ancestor", moved, "refunds"], { cwd: fork }).status).toBe(0);
    const result = recordAt(home, "refunds")?.json?.result as SentResult | undefined;
    expect(result?.repos.find((repo) => repo.repo === "checkout-api")?.base).toBe(moved);
  });
});
