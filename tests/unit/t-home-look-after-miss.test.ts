// covers: function:refreshHomeClaims, function:teamHomeClaims, function:unitTakeLook, function:buildClaimNotes
//
// A look at the team's repository that did not come back in time (a network
// blip, a slow machine), on the three paths a person meets it: the lead's
// board and status, the take offer of a teammate's fresh clone, and a team's
// build. The person's next message looks once again; a look that misses says
// its line on its own step, again at a second miss; a step with no message
// since does not look; and the news comes once the repository answers. In a
// clone that holds a second build of the same plan, the next message earns the
// look of the build in hand, never the silent check of the other build.
//
// The look is slowed past its limit by git's own pack hook: a script that waits
// 6 seconds, named in a global config file of the case's own (which includes the
// runner's), given to one step's environment only. Every step that must reach
// the repository runs without it. Each message that must earn a look follows a
// step whose look waited out its limit, so it is always in a later second.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { countedMiss } from "../harness/look-again.ts";
import { builtHere, oneRepoTeams } from "../harness/own-repo-teams.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import {
  cleanupTeamBuild,
  cloneOf,
  HOME_RECORD,
  hook,
  inSpace,
  makePlanHomeWithRemote,
  mergeOnHost,
  next,
  ORCH,
  personsChat,
  refundsTaken,
  run,
  teamWorkspace,
  tempDir,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

type Env = NodeJS.ProcessEnv;
type Step = Record<string, unknown>;

const posix = (path: string): string => path.replace(/\\/g, "/");
const noticesOf = (d: Step): string[] => (d.change_notices ?? []) as string[];
const shown = (d: Step): string => JSON.stringify(d).slice(0, 1500);

// The person's message in their chat, through the prompt hook as the host runs it.
const says = (dir: string, session: string, words: string): void => {
  const said = hook(dir, personsChat(session), { hook_event_name: "UserPromptSubmit", session_id: session, prompt: words });
  expect(said.status, said.out).toBe(0);
};

// The slowed look: each fetch with something to pack meets the hook and leaves a
// mark, then waits past the look's limit. A look that missed puts its copies
// back, so the next look has the same to pack and meets the hook again.
interface Slowed { env: (base: Env) => Env; marks: () => number }
function slowedLook(): Slowed {
  const dir = tempDir("slow-look");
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

// A step under the slowed look: whether it looked (the hook ran), and whether it says the path's line. Taken as it
// is: the case meets the line on purpose, so the step helper does not look once more.
function slowedStep(slow: Slowed, dir: string, chat: Env, said: (line: string) => boolean): { looked: boolean; said: boolean } {
  const before = slow.marks();
  const step = next(dir, slow.env(chat), [], ORCH, { lookAgain: false });
  return { looked: slow.marks() > before, said: noticesOf(step).some(said) };
}

describe("a look at the team's repository that did not come back in time", () => {
  test("the lead's board: each message after it looks once again, a second miss says the line again, a step with no message does not look, status says it, and the sign-off question comes once the repository answers", () => {
    const slow = slowedLook();
    // The lead's sign-off on, alice's refunds pushed and merged on the host.
    const home = oneRepoTeams();
    expect(run(UNIT, ["lead-sign-off", "on"], home.dir).status).toBe(0);
    const alice = cloneOf(home.remote, "alice");
    builtHere(alice, "refunds", "refunds.ts");
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(home.remote, "refunds", "merge");
    const session = "look-after-miss-board";
    const chat = personsChat(session);
    const line = `${basename(home.remote)} could not be reached just now, so the board may be behind: it shows what I last read from it.`;
    const isLine = (said: string): boolean => said === line && countedMiss(said) === "the lead's board";
    says(home.dir, session, "/aidlc");
    const first = slowedStep(slow, home.dir, chat, isLine);
    says(home.dir, session, "carry on");
    const second = slowedStep(slow, home.dir, chat, isLine);
    const noMessage = slowedStep(slow, home.dir, chat, isLine);
    const before = slow.marks();
    const status = run(UTILITY, ["status"], home.dir, slow.env(chat));
    expect(status.status, status.out).toBe(0);
    const statusLook = { looked: slow.marks() > before, said: status.out.includes(line) };
    says(home.dir, session, "carry on");
    const answered = next(home.dir, chat);
    expect({
      first, second, noMessage, status: statusLook,
      answered: [answered.ask_type, answered.question, noticesOf(answered).includes("the repo merged refunds. Written on the plan.")],
    }, shown(answered)).toEqual({
      first: { looked: true, said: true },
      second: { looked: true, said: true },
      noMessage: { looked: false, said: false },
      status: { looked: true, said: true },
      answered: ["unit-signoff", "refunds came back from alice: the repo merged. Sign it off?", true],
    });
  });

  test("a teammate's fresh clone: each message after it looks once again, a second miss says the line again, and the Units to take come once the repository answers", () => {
    const slow = slowedLook();
    const home = makePlanHomeWithRemote();
    const bob = cloneOf(home.remote, "bob");
    const session = "look-after-miss-take";
    const chat = personsChat(session);
    const isLine = (said: string): boolean =>
      /^\S+ could not be read just now \(it did not answer in time\), so what is ready to take in .+ may be behind\.$/.test(said) &&
      countedMiss(said) === "the take offer";
    says(bob, session, "/aidlc");
    const first = slowedStep(slow, bob, chat, isLine);
    says(bob, session, "/aidlc");
    const second = slowedStep(slow, bob, chat, isLine);
    says(bob, session, "/aidlc");
    const answered = next(bob, chat);
    const starts = ((answered.choices ?? []) as Array<{ label: string }>).map((choice) => choice.label);
    expect({ first, second, answered: [answered.ask_type, starts.includes("Start refunds")] }, shown(answered)).toEqual({
      first: { looked: true, said: true },
      second: { looked: true, said: true },
      answered: ["unit-take", true],
    });
  });

  test("a team's build: each message after it looks once again at the same stage, a second miss says the line again, and the lead's news comes once the repository answers", () => {
    const slow = slowedLook();
    // refunds taken by alice; then the lead's project closes the plan, so the plan has news for her build.
    const { home, alice } = refundsTaken();
    const archived = run(UTILITY, ["intent", "archive", HOME_RECORD], home.dir);
    expect(archived.status, archived.out).toBe(0);
    const session = "look-after-miss-build";
    const chat = personsChat(session);
    const isLine = (said: string): boolean =>
      /^.+ could not be read just now \(it did not answer in time\), so news from (it|them) may be behind\./.test(said) &&
      countedMiss(said) === "the builder's step";
    says(alice, session, "/aidlc");
    const first = slowedStep(slow, alice, chat, isLine);
    says(alice, session, "/aidlc");
    const second = slowedStep(slow, alice, chat, isLine);
    says(alice, session, "/aidlc");
    const answered = next(alice, chat);
    const closed = noticesOf(answered).some((said) =>
      /^The plan of fixture in checkout-api was closed by lead, \d{1,2} [A-Z][a-z]{2}\. Your build of refunds is still here: carry it on, or tell me and I will hand it back\.$/.test(said));
    expect({ first, second, closed }, shown(answered)).toEqual({
      first: { looked: true, said: true },
      second: { looked: true, said: true },
      closed: true,
    });
  });

  test("a clone that holds a second build of the same plan: the build's look is the one the next message earns, so a second miss says the build's line again, and the lead's news comes once the repository answers", () => {
    const slow = slowedLook();
    // One workspace takes two Units of one plan; checkout-ui, the last taken, is the build in hand. Then the lead's
    // project closes the plan, so the plan has news for both.
    const home = makePlanHomeWithRemote();
    const pay = teamWorkspace(home.hosts, "pay");
    inSpace(pay, "payments");
    for (const unit of ["refunds", "checkout-ui"]) {
      const took = run(UNIT, ["take", unit, "--plan", home.id8, "--from", home.hosts["checkout-api"]], pay);
      expect(took.status, took.out).toBe(0);
    }
    const archived = run(UTILITY, ["intent", "archive", HOME_RECORD], home.dir);
    expect(archived.status, archived.out).toBe(0);
    const session = "look-after-miss-second-build";
    const chat = personsChat(session);
    const isLine = (said: string): boolean =>
      /^.+ could not be read just now \(it did not answer in time\), so news from (it|them) may be behind\./.test(said) &&
      countedMiss(said) === "the builder's step";
    says(pay, session, "/aidlc");
    const first = slowedStep(slow, pay, chat, isLine);
    says(pay, session, "/aidlc");
    const second = slowedStep(slow, pay, chat, isLine);
    says(pay, session, "/aidlc");
    const answered = next(pay, chat);
    const closed = noticesOf(answered).some((said) =>
      /^The plan of fixture in checkout-api was closed by lead, \d{1,2} [A-Z][a-z]{2}\. Your build of checkout-ui is still here: carry it on, or tell me and I will hand it back\.$/.test(said));
    expect({ first, second, closed }, shown(answered)).toEqual({
      first: { looked: true, said: true },
      second: { looked: true, said: true },
      closed: true,
    });
  });
});
