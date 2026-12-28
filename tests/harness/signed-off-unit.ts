// The state the cases of the lead's sign-off after a later commit start from, which the t-unit-signoff-later-commit
// files and t-unit-signoff-holds share: a Unit on the workspace's own repository, built and pushed through AI-DLC and
// signed off by the lead before any merge, and the ways a commit reaches its branch without AI-DLC.
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixtureIntentId8 } from "./fixtures.ts";
import { builtHere, oneRepoTeams } from "./own-repo-teams.ts";
import { claimPayload, cloneOf, ENV, git, type makeHome, mergeOnHost, next, run, tempDir, UNIT } from "./team-build.ts";

export type Home = ReturnType<typeof makeHome>;
export type Step = Record<string, unknown>;
export type Files = Record<string, string>;

export const FIX = { "src/refunds.ts": 'export const built = "refunds, one line fixed";\n' };
export const NEW_FILE = { "src/totals.ts": "export const totals = 1;\n" };
export const AGAIN = "refunds has changed since you signed it off, so I'm asking again. Sign it off?";
export const NOT_MERGED = `refunds came back from alice: the repo not merged yet. ${AGAIN}`;
export const MERGED = `refunds came back from alice: the repo merged. ${AGAIN}`;

export const shown = (step: Step): string => JSON.stringify(step).slice(0, 1500);
export const asked = (step: Step): unknown[] => [step.ask_type, step.question];
export const noticesOf = (step: Step): string => ((step.change_notices ?? []) as string[]).join(" ");
export const wordOf = (home: Home): Record<string, unknown> =>
  (JSON.parse(git(home.remote, ["show", `refs/aidlc/plans/${fixtureIntentId8(home.dir)}:plan.json`])) as
    { units: Array<{ name: string; word?: Record<string, unknown> }> }).units.find((entry) => entry.name === "refunds")?.word ?? {};

// The last commit of the Unit's branch the lead's project has on record for it.
export const recordedHead = (home: Home): string =>
  ((claimPayload(home.remote, fixtureIntentId8(home.dir), "refunds")?.result as { repos: Array<{ heads: string[] }> }).repos[0].heads.at(-1))!;

function puts(dir: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git(dir, ["add", "-f", "--", path]);
  }
}

// refunds built by alice, pushed through AI-DLC and signed off by the lead, before any merge. `signOff` false: the
// lead's sign-off is off; `signed` false: it is on and not given yet. `onMain`: files main has before the take; `code`:
// what the Unit writes in src/refunds.ts; `into`: a branch other than main that the team merges into.
export function signedOff(options: { signOff?: boolean; signed?: boolean; onMain?: Files; code?: string; into?: string } = {}):
  { home: Home; alice: string; record: string } {
  const home = oneRepoTeams();
  if (options.onMain !== undefined) {
    puts(home.dir, options.onMain);
    git(home.dir, ["commit", "-q", "-m", "on main before the Unit"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
  }
  if (options.into !== undefined) {
    const team = join(home.dir, "aidlc", "spaces", "default", "memory", "team.md");
    writeFileSync(team, readFileSync(team, "utf-8").replace("## Way of Working\n", `## Way of Working\n\n- **Integration branch**: ${options.into}\n`));
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", `we merge into ${options.into}`]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    git(home.dir, ["switch", "-q", "-c", options.into]);
    git(home.dir, ["push", "-q", "-u", "origin", options.into]);
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
  }
  if (options.signOff !== false) expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
  const alice = cloneOf(home.remote, "alice");
  const record = builtHere(alice, "refunds", "refunds.ts");
  if (options.code !== undefined) writeFileSync(join(alice, "src", "refunds.ts"), options.code);
  const pushed = run(UNIT, ["push"], alice);
  expect(pushed.status, pushed.out).toBe(0);
  if (options.signOff !== false && options.signed !== false) signs(home);
  return { home, alice, record };
}

export function signs(home: Home): string {
  const signed = run(UNIT, ["sign-off", "refunds", "--person-words", "looks right"], home.dir);
  expect(signed.status, signed.out).toBe(0);
  return String(signed.json?.notice);
}

// The lead's first sign-off, given once a commit by hand is on the branch: the question of a result that came back.
export function signsHandCommit(home: Home, alice: string, files: Files = FIX): void {
  byHand(alice, files);
  const step = next(home.dir);
  expect(asked(step), shown(step)).toEqual(["unit-signoff", "refunds came back from alice: the repo not merged yet. Sign it off?"]);
  signs(home);
}

// alice's own git, in her clone on the Unit's branch: a commit and a push AI-DLC takes no part in. `to`: where it goes.
export function byHand(alice: string, files: Files, to = "refs/heads/refunds"): void {
  puts(alice, files);
  git(alice, ["commit", "-q", "-m", "fix by hand"]);
  git(alice, ["push", "-q", "origin", `HEAD:${to}`]);
}

// alice makes the Unit's commits over as one of her own, in her clone: the commit on record is not beneath it.
export function madeOver(alice: string, files: Files): void {
  git(alice, ["reset", "-q", "--soft", "origin/main"]);
  puts(alice, files);
  git(alice, ["commit", "-q", "-m", "refunds, made over"]);
}

// The same, pushed by force with her own git.
export function rewrites(home: Home, alice: string, files: Files): void {
  madeOver(alice, files);
  git(alice, ["push", "-q", "--force", "origin", "HEAD:refs/heads/refunds"]);
  expect(spawnSync("git", ["merge-base", "--is-ancestor", recordedHead(home), "refunds"], { cwd: home.remote }).status).toBe(1);
}

// A step of alice's inside the Unit's build: its look sends the branch's last commit to the lead's record.
export const aliceLooks = (alice: string): Step => next(alice, { ...ENV, AIDLC_SESSION_OVERRIDE: "t-later-commit-alice" });

// The host's own clone, on the Unit's branch, with `into` moved on by `files`.
function hostWithMainMovedOn(host: string, into: string, files: Files): string {
  const dir = join(tempDir("host"), "repo");
  git(tempDir("host-parent"), ["clone", "-q", "--branch", into, host, dir]);
  git(dir, ["config", "user.name", "host"]);
  git(dir, ["config", "user.email", "host@example.test"]);
  puts(dir, files);
  git(dir, ["commit", "-q", "-m", `${into} moves on`]);
  git(dir, ["push", "-q", "origin", `HEAD:${into}`]);
  git(dir, ["switch", "-q", "refunds"]);
  return dir;
}

const MOVED_ON = { "README.md": "# Fixture\n\nMoved on.\n" };

// The host's Update branch: main, moved on, merged into the Unit's branch there.
export function updateBranchOnHost(host: string, files: Files = MOVED_ON, into = "main"): void {
  const dir = hostWithMainMovedOn(host, into, files);
  git(dir, ["merge", "-q", "--no-edit", `origin/${into}`]);
  git(dir, ["push", "-q", "origin", "refunds"]);
}

// The host's rebase of the Unit's branch onto a main that moved on: new commits, the same change.
export function rebaseOnHost(host: string): void {
  const dir = hostWithMainMovedOn(host, "main", MOVED_ON);
  git(dir, ["rebase", "-q", "main"]);
  git(dir, ["push", "-q", "--force", "origin", "refunds"]);
}

export type MergeKind = "merge" | "squash" | "rebase" | "fast-forward";
export function merges(home: Home, how: MergeKind): void {
  if (how === "fast-forward") git(home.remote, ["update-ref", "refs/heads/main", "refs/heads/refunds"]);
  else mergeOnHost(home.remote, "refunds", how);
}

export const isDone = (home: Home): void => {
  const step = next(home.dir);
  expect(step.ask_type, shown(step)).toBeUndefined();
  expect(wordOf(home).done).toBe(true);
};

// git's own copy of the Unit's branch in the lead's clone; "" where there is none.
export const branchCopy = (home: Home): string =>
  spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/refunds"], { cwd: home.dir, encoding: "utf-8" }).stdout.trim();

// The Unit's branch deleted on the host; git's own copy of it stays as the lead's clone last fetched it.
export function branchDeleted(home: Home): void {
  spawnSync("git", ["branch", "-q", "-D", "refunds"], { cwd: home.remote });
  expect(spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/refunds"], { cwd: home.remote }).status).not.toBe(0);
}

// The branch deleted on the host and git's own copy of it pruned too.
export function branchGone(home: Home): void {
  branchDeleted(home);
  spawnSync("git", ["update-ref", "-d", "refs/remotes/origin/refunds"], { cwd: home.dir });
  expect(branchCopy(home)).toBe("");
}
