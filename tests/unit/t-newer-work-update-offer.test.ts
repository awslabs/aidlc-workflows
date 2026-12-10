// covers: function:newerWorkOffer, function:takeUpdateAnswer, function:updateAnswerStep, function:newerStateStep, function:newerStateRelease, function:newerWorkInstall, function:refuseNewerWork, function:newerWorkGoingBackLine, function:newerSetUpOf
//
// Work a newer AI-DLC wrote (a State Version above the one this build reads):
// on a native install the person meets one question, never a dead end. Yes
// hands the agent the update, the project's refresh and the command that
// carries on with what the person typed, kept under the question's id; Not now
// says one line. Nothing is written under a record this build cannot read. A
// copy, a pinned project and a package manager's install hear their own step.
// The claim and release commands never act on such work. A project whose
// AI-DLC files a newer release set up meets the same question at the one step
// such a release's skill brings: a flag this build does not take, on its own.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  cleanupTestProject,
  createOrchestrationTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import { renderTestingContract, resolveTestingPosture } from "../../dist-release/claude/.claude/tools/aidlc-testing-posture.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { cleanupTeamBuild, cloneOf, git, HOME_RECORD, homeState, makeHome, run as teamRun, sharePlan, STATE } from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS * 2);

const NATIVE = join(REPO_ROOT, "dist-release", "claude", ".claude", "tools");
const COPY = join(REPO_ROOT, "dist", "claude", ".claude", "tools");
const OFFER = "This plan was set up with a newer AI-DLC, and this computer has ";
const NOT_NOW = "Leaving it as it is. Ask me to update AI-DLC whenever you're ready, and I'll carry on.";
const VERSION = (readFileSync(join(REPO_ROOT, "core", "tools", "aidlc-version.ts"), "utf-8")
  .match(/AIDLC_VERSION = "([^"]+)"/) ?? [])[1];

const projects: string[] = [];
afterAll(() => {
  for (const proj of projects) cleanupTestProject(proj);
  cleanupTeamBuild();
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function stateWithVersion(version: string): string {
  return `# AI-DLC State Tracking

## Project Information
- **Project**: newer work
- **Project Type**: Greenfield
- **Scope**: feature
- **State Version**: ${version}
- **Skeleton Stance**: on

## Runtime State
- **Revision Count**: 0

## Stage Progress

### INCEPTION PHASE
- [-] domain-design \u2014 EXECUTE

## Current Status
- **Lifecycle Phase**: INCEPTION
- **Current Stage**: domain-design
- **Status**: Running
`;
}

// Newer work here is 10: this build reads 8 and the 9 team work says.
function project(version = "10"): string {
  const proj = createOrchestrationTestProject();
  projects.push(proj);
  writeFileSync(seededStateFile(proj), stateWithVersion(version), "utf-8");
  return proj;
}

function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["AIDLC_UNATTENDED", "AWS_AIDLC_DEFAULT_SCOPE", "AIDLC_COMPILED_EXECUTABLE", "CLAUDE_PROJECT_DIR"]) delete env[key];
  return { ...env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1", ...extra };
}

type Step = Record<string, unknown> & {
  kind?: string;
  message?: string;
  question?: string;
  narration?: string;
  choices?: Array<{ label: string; detail?: string; command?: string }>;
};

// One engine command, with --project-dir in front of any words after `--`.
function run(tools: string, proj: string, args: string[], env = childEnv()): { status: number; step: Step; out: string } {
  const at = args.indexOf("--");
  const full = at < 0 ? [...args, "--project-dir", proj] : [...args.slice(0, at), "--project-dir", proj, ...args.slice(at)];
  const sub = full[0] === "report" || full[0] === "next" ? "aidlc-orchestrate.ts" : full.shift()!;
  const r = spawnSync(process.execPath, [join(tools, sub), ...full], {
    cwd: proj,
    encoding: "utf-8",
    env,
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  let step: Step = {};
  try {
    step = JSON.parse((r.stdout ?? "").trim());
  } catch {
    step = {};
  }
  return { status: r.status ?? -1, step, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// The command a choice runs, as `next` arguments.
function answerArgs(command: string | undefined): string[] {
  const tail = (command ?? "").split(" orchestrate next ")[1];
  if (!tail) throw new Error(`not a next command: ${command}`);
  return tail.split(" ");
}

// Every file git would keep under the work's record: the state, its audit and
// its artifacts, never the engine's own runtime folder.
function recordFiles(proj: string): Record<string, string> {
  const root = seededRecordDir(proj);
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name === ".aidlc-engine") continue;
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(root, path)] = readFileSync(path, "utf-8");
    }
  };
  walk(root);
  return out;
}

describe("work a newer AI-DLC wrote: the update offer on a native install", () => {
  test("a request on it is one question, with Arden's sentence, update-and-carry-on and Not now", () => {
    const proj = project();
    const { step } = run(NATIVE, proj, ["next", "--", "add a login page"]);
    expect(step.kind, JSON.stringify(step)).toBe("ask");
    expect(step.ask_type).toBe("ai-dlc-update");
    expect(step.response_route).toBe("command");
    expect(step.question).toBe(`${OFFER}${VERSION}. Want me to update AI-DLC now and carry on?`);
    expect(step.question_id).toBeUndefined();
    const [yes, notNow] = step.choices ?? [];
    expect(yes?.label).toBe("Update and carry on");
    expect(notNow?.label).toBe("Not now");
    const id = /--request ([0-9a-f]{8})$/.exec(yes?.command ?? "")?.[1];
    expect(id, yes?.command).toBeDefined();
    expect(yes?.command).toBe(`aidlc engine orchestrate next --update-ai-dlc now --request ${id}`);
    expect(notNow?.command).toBe(`aidlc engine orchestrate next --update-ai-dlc later --request ${id}`);
    expect(JSON.stringify(step)).not.toMatch(/Incompatible workflow state|Upgrade the framework|state schema|stage graph/);
  });

  test("yes hands out the update, the project's refresh and the carry-on, in that order", () => {
    const proj = project();
    const asked = run(NATIVE, proj, ["next", "--", "add a login page"]).step;
    const yes = answerArgs(asked.choices?.[0]?.command);
    const id = yes.at(-1);
    const { step } = run(NATIVE, proj, ["next", ...yes]);
    expect(step.kind).toBe("print");
    const message = step.message ?? "";
    const update = message.indexOf("`aidlc update`");
    const refresh = message.indexOf("`aidlc config --harness claude --yes`");
    const carry = message.indexOf(`\`aidlc engine orchestrate next --update-ai-dlc done --request ${id}\``);
    expect(update, message).toBeGreaterThan(-1);
    expect(refresh).toBeGreaterThan(update);
    expect(carry).toBeGreaterThan(refresh);
  });

  test("Not now says its one line and stops", () => {
    const proj = project();
    const asked = run(NATIVE, proj, ["next", "--", "add a login page"]).step;
    const { step } = run(NATIVE, proj, ["next", ...answerArgs(asked.choices?.[1]?.command)]);
    expect(step.kind).toBe("print");
    expect(step.message).toBe(`Tell the person in one line: ${JSON.stringify(NOT_NOW)} Then stop.`);
  });

  test("the offer, Not now, yes and a carry-on this build still cannot read leave the record as it was", () => {
    const proj = project();
    const before = recordFiles(proj);
    const asked = run(NATIVE, proj, ["next", "--", "add a login page"]).step;
    const yes = answerArgs(asked.choices?.[0]?.command);
    run(NATIVE, proj, ["next", ...answerArgs(asked.choices?.[1]?.command)]);
    run(NATIVE, proj, ["next", ...yes]);
    run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)]);
    expect(recordFiles(proj)).toEqual(before);
  });

  test("after an update that left this build in place, the carry-on says so once and never asks again", () => {
    const proj = project();
    const asked = run(NATIVE, proj, ["next", "--", "add a login page"]).step;
    const yes = answerArgs(asked.choices?.[0]?.command);
    const { step } = run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)]);
    expect(step.kind).toBe("print");
    expect(step.message).toBe(
      `Tell the person in one line: ${JSON.stringify(
        `AI-DLC is still ${VERSION} on this computer, so this plan, set up with a newer AI-DLC, cannot carry ` +
          "on here until `aidlc update` brings that release to this computer.",
      )} Then stop.`,
    );
    expect(JSON.stringify(step)).not.toContain("Carrying on with your earlier request");
    expect(JSON.stringify(step)).not.toContain("add a login page");
  });

  // The update brings a release that reads the record: 8, or the 9 of team
  // work a 2.11 teammate meets (this build reads both).
  for (const reads of ["8", "9"]) test(`once the record reads here (State Version ${reads}), the carry-on runs what the person typed, once, in the chat that typed it`, () => {
    const proj = project();
    // One Claude Code chat asks and carries on: the host names it in the agent's shell.
    const chat = childEnv({ CLAUDE_CODE_SESSION_ID: randomUUID(), CLAUDE_PID: String(process.pid) });
    const asked = run(NATIVE, proj, ["next", "--", "add a login page"], chat).step;
    const yes = answerArgs(asked.choices?.[0]?.command);
    // The update stands in: the release now running reads this record.
    writeFileSync(seededStateFile(proj), stateWithVersion(reads), "utf-8");
    const carried = run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)], chat).step;
    expect(carried.narration).toBe("Carrying on with your earlier request.");
    // The step is the one the words get when typed on work this build reads.
    const typed = run(NATIVE, project(reads), ["next", "--", "add a login page"]).step;
    const ids = (step: Step) => JSON.stringify({ ...step, narration: undefined }).replace(/--request [0-9a-f]{8}/g, "--request <id>");
    expect(ids(carried)).toBe(ids(typed));
    const again = run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)], chat).step;
    expect(again.message ?? "").toContain("already used once");
  });

  test("a report on it, a claim and a release are the same offer, never the claim", () => {
    for (const args of [
      ["report", "--stage", "domain-design", "--result", "approved"],
      ["next", "--claim", "u1"],
      ["next", "--release", "u1"],
    ]) {
      const { step } = run(NATIVE, project(), args);
      expect(step.ask_type, `${args.join(" ")}: ${JSON.stringify(step)}`).toBe("ai-dlc-update");
      expect(JSON.stringify(step)).not.toContain("--claim u1`");
    }
  });

  test("a request for new work names the work selected here", () => {
    const { step } = run(NATIVE, project(), ["next", "--new-intent", "--", "a separate thing"]);
    expect(step.ask_type, JSON.stringify(step)).toBe("ai-dlc-update");
    expect(step.question).toStartWith("The work selected here was set up with a newer AI-DLC, and this computer has ");
  });

  test("a State Version no release on this build's list writes says a newer AI-DLC", () => {
    const { step } = run(NATIVE, project("10"), ["next"]);
    expect(step.question).toStartWith("This plan was set up with a newer AI-DLC, and this computer has ");
  });

  test("an answer the question did not supply runs nothing", () => {
    const { step } = run(NATIVE, project(), ["next", "--update-ai-dlc", "maybe"]);
    expect(step.kind).toBe("error");
    expect(step.message).toContain("--update-ai-dlc answers the AI-DLC update question");
  });
});

describe("work a newer AI-DLC wrote: installs AI-DLC does not update itself", () => {
  test("an unattended run hears the step, never a question nobody is there to answer, and keeps nothing", () => {
    const proj = project();
    const { step } = run(NATIVE, proj, ["next", "--", "add a login page"], childEnv({ AIDLC_UNATTENDED: "1" }));
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain(`${OFFER}${VERSION}. To carry on: \`aidlc update\``);
    expect(existsSync(join(proj, "aidlc", ".aidlc-engine", "sessions", "restarts"))).toBe(false);
  });

  test("a copy installed by hand hears its own setup command from the newer release, never the question", () => {
    const { step } = run(COPY, project(), ["next", "--", "add a login page"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    const message = step.message ?? "";
    expect(message).toContain("This plan was set up with a newer AI-DLC, and this project has AI-DLC");
    expect(message).toContain("copied in by hand");
    expect(message).toContain(`\`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts config --harness claude --from <that file>")}\``);
    expect(message).toEndWith(" Then stop.");
  });

  test("a pinned project hears that the pin is the team's, never the question", () => {
    const proj = project();
    writeFileSync(join(proj, ".aidlc-version"), `${VERSION}\n`);
    const { step } = run(NATIVE, proj, ["next"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain(`this project is pinned to AI-DLC ${VERSION} in .aidlc-version`);
    expect(step.message).toContain("the pin changes for everyone on the project");
  });

  // Homebrew and Nix own an install only on macOS and Linux, where their paths are absolute as written.
  test.skipIf(process.platform === "win32")("a package manager's install hears the manager's own upgrade", () => {
    const { step } = run(NATIVE, project(), ["next"], childEnv({ AIDLC_COMPILED_EXECUTABLE: "/opt/homebrew/bin/aidlc" }));
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain("from Homebrew. To carry on: brew upgrade aidlc, then `aidlc config --harness claude --yes`");
  });
});

describe("work a newer AI-DLC wrote: the unit commands", () => {
  for (const verb of ["claim", "release"]) {
    test(`unit ${verb} fails with the step and writes nothing`, () => {
      const proj = project();
      const before = recordFiles(proj);
      const r = run(NATIVE, proj, ["aidlc-unit.ts", verb, "u1"]);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain("This plan was set up with a newer AI-DLC, and this computer has ");
      expect(r.out).toContain("`aidlc update`");
      expect(recordFiles(proj)).toEqual(before);
      expect(existsSync(join(proj, ".git", "refs", "aidlc"))).toBe(false);
    });
  }
});

// #2783's own doors: a teammate's clone of team work, with nothing selected,
// where the lead's work on disk is one a newer AI-DLC set up. The look and a
// teammate's first words put the same question; its yes runs the update; after
// it the work carries on to its Units, or says once that this build is still
// the older one; the take says the step a claim says.
describe("work a newer AI-DLC wrote, in a teammate's clone with nothing selected", () => {
  function teammateClone(): { clone: string; leadState: string } {
    const home = makeHome({ state: homeState().replace("- **State Version**: 8", "- **State Version**: 10") });
    expect(teamRun(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    sharePlan(home);
    const clone = cloneOf(home.remote, "bob");
    return { clone, leadState: join(clone, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md") };
  }
  const chatEnv = () => childEnv({ CLAUDE_CODE_SESSION_ID: randomUUID(), CLAUDE_PID: String(process.pid), GIT_TERMINAL_PROMPT: "0" });
  // `next` with the person's words after its flags, as the agent hands them on.
  function nextIn(clone: string, words: string[], env: NodeJS.ProcessEnv): Step {
    const r = spawnSync(process.execPath, [join(NATIVE, "aidlc-orchestrate.ts"), "next", "--project-dir", clone, ...words], {
      cwd: clone, encoding: "utf-8", env, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    try {
      return JSON.parse((r.stdout ?? "").trim()) as Step;
    } catch {
      return {};
    }
  }

  // A teammate's first words as the agent hands them on unmarked (words after
  // `--` are read by the routing question instead, which selects the work).
  for (const typed of [[], ["we want to take refunds"]]) {
    test(`${typed.length === 0 ? "a bare look" : "a teammate's first words"}: the question, its yes the update, then the work's Units or the still line once`, () => {
      const { clone, leadState } = teammateClone();
      const chat = chatEnv();
      const asked = nextIn(clone, typed, chat);
      expect(asked.kind, JSON.stringify(asked).slice(0, 600)).toBe("ask");
      expect(asked.question).toStartWith(OFFER);
      // Not now: main's one line.
      expect(String(run(NATIVE, clone, ["next", ...answerArgs(asked.choices?.[1]?.command)], chat).step.message)).toContain(NOT_NOW);
      // Yes: the update, the project's refresh, then the carry-on with the kept request.
      const yes = answerArgs(asked.choices?.[0]?.command);
      const update = run(NATIVE, clone, ["next", ...yes], chat).step;
      expect(update.kind, JSON.stringify(update).slice(0, 600)).toBe("print");
      expect(update.message).toContain("aidlc update");
      expect(update.message).toContain(`next --update-ai-dlc done ${yes.slice(2).join(" ")}`);
      // The update left this build in place: said once, never the question.
      const still = run(NATIVE, clone, ["next", "--update-ai-dlc", "done", ...yes.slice(2)], chat).step;
      expect(still.kind).not.toBe("ask");
      expect(String(still.message)).toContain("cannot carry on here until `aidlc update` brings that release to this computer");
      // Once the release running reads the work: its Units.
      const again = nextIn(clone, typed, chat);
      const yesAgain = answerArgs(again.choices?.[0]?.command);
      writeFileSync(leadState, readFileSync(leadState, "utf-8").replace("- **State Version**: 10", "- **State Version**: 9"));
      const carried = JSON.stringify(run(NATIVE, clone, ["next", "--update-ai-dlc", "done", ...yesAgain.slice(2)], chat).step);
      expect(carried, carried.slice(0, 600)).toContain("refunds");
      expect(carried).not.toContain(OFFER);
    });
  }

  // A take reads the plan's own format, which this release reads (t-plan-read has the take of a newer plan).
  test("the claim of one of its Units, the lead's work selected, says the step, and writes nothing", () => {
    const { clone } = teammateClone();
    const picked = run(NATIVE, clone, ["aidlc-utility.ts", "intent", "switch", HOME_RECORD]);
    expect(picked.status, picked.out).toBe(0);
    const claim = run(NATIVE, clone, ["aidlc-unit.ts", "claim", "refunds"]);
    expect(claim.status, claim.out).not.toBe(0);
    expect(claim.out).toContain(`${OFFER}${VERSION}. To carry on: \`aidlc update\`, then \`aidlc config --harness claude --yes\` in this project.`);
    expect(readdirSync(join(clone, "aidlc", "spaces")).some((space) => existsSync(join(clone, "aidlc", "spaces", space, "intents")) &&
      readdirSync(join(clone, "aidlc", "spaces", space, "intents")).some((name) => name.endsWith("-refunds")))).toBe(false);
  });
});

// A project whose AI-DLC files a newer release set up, with no record a newer
// AI-DLC wrote: that release's skill sends a flag this build does not take, on
// its own, and on a native install the person meets the update question in
// place of the print that tells the agent to try again with their words. A line
// with their words, and every other step, gets its usual answer.
describe("a project a newer AI-DLC set up: a step this build does not know", () => {
  const SET_UP = (() => {
    const [major, minor] = String(VERSION).split(".").map(Number);
    return `${major}.${minor + 1}.0`;
  })();
  const ASK = `This project was set up with a newer AI-DLC, ${SET_UP}, and this computer has ${VERSION}. ` +
    "Want me to update AI-DLC now and carry on?";
  const untaken = (named: string) =>
    `\`next\` does not take \`${named}\`. If it is your own argument, run \`aidlc engine orchestrate next\` again with ` +
    "only the person's words. If it is part of what the person asked for, run `aidlc engine orchestrate next` again " +
    "with `--` before their words, word for word, which keeps every token of theirs. If they meant a setting, run " +
    "`aidlc engine orchestrate next` again with the flag `next` takes and their words. If you cannot tell, ask them " +
    "once in plain words.";

  // The stamp a release writes into the harness folder it sets up (scripts/package.ts), which is all the
  // project's own release is read from.
  function stamp(proj: string, release: string, harnessDir = ".claude", distribution = "claude"): void {
    const dir = join(proj, harnessDir, "tools", "data");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "aidlc-stamp.json"),
      `${JSON.stringify({ schemaVersion: 1, frameworkVersion: release, distribution, harnessDir }, null, 2)}\n`);
  }
  function setUpBy(release = SET_UP): string {
    const proj = createOrchestrationTestProject();
    projects.push(proj);
    stamp(proj, release);
    return proj;
  }

  test("a flag this build does not take, on its own, is the update question in the project's words", () => {
    for (const args of [["next", "--take-from"], ["next", "--take-from", "shop"]]) {
      const { step } = run(NATIVE, setUpBy(), args);
      expect(step.kind, `${args.join(" ")}: ${JSON.stringify(step)}`).toBe("ask");
      expect(step.ask_type).toBe("ai-dlc-update");
      expect(step.question).toBe(ASK);
      const [yes, notNow] = step.choices ?? [];
      expect(yes?.label).toBe("Update and carry on");
      expect(notNow?.label).toBe("Not now");
      expect(yes?.command).toMatch(/^aidlc engine orchestrate next --update-ai-dlc now --request [0-9a-f]{8}$/);
      expect(notNow?.command).toMatch(/^aidlc engine orchestrate next --update-ai-dlc later --request [0-9a-f]{8}$/);
    }
  });

  test("its yes hands out the update, the project's refresh and the carry-on, never the question again", () => {
    const proj = setUpBy();
    const asked = run(NATIVE, proj, ["next", "--take-from"]).step;
    expect(asked.kind, JSON.stringify(asked)).toBe("ask");
    const yes = answerArgs(asked.choices?.[0]?.command);
    const { step } = run(NATIVE, proj, ["next", ...yes]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    const message = step.message ?? "";
    const update = message.indexOf("`aidlc update`");
    const refresh = message.indexOf("`aidlc config --harness claude --yes`");
    const carry = message.indexOf(`\`aidlc engine orchestrate next --update-ai-dlc done --request ${yes.at(-1)}\``);
    expect(update, message).toBeGreaterThan(-1);
    expect(refresh).toBeGreaterThan(update);
    expect(carry).toBeGreaterThan(refresh);
  });

  test("after an update that left this build in place, the carry-on says so once and never asks again", () => {
    const proj = setUpBy();
    const asked = run(NATIVE, proj, ["next", "--take-from"]).step;
    expect(asked.kind, JSON.stringify(asked)).toBe("ask");
    const yes = answerArgs(asked.choices?.[0]?.command);
    const { step } = run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toBe(
      `Tell the person in one line: ${JSON.stringify(
        `AI-DLC is still ${VERSION} on this computer, and this project was set up with a newer one, ${SET_UP}, so ` +
          "I can't carry on here yet. Once `aidlc update` brings that release to this computer, ask me again and " +
          "I'll carry on.",
      )} Then stop.`,
    );
    expect(JSON.stringify(step)).not.toContain("Carrying on with your earlier request");
  });

  test("once the project's files are this build's, the carry-on runs what was kept, once", () => {
    const proj = setUpBy();
    const chat = childEnv({ CLAUDE_CODE_SESSION_ID: randomUUID(), CLAUDE_PID: String(process.pid) });
    const asked = run(NATIVE, proj, ["next", "--take-from"], chat).step;
    expect(asked.kind, JSON.stringify(asked)).toBe("ask");
    const yes = answerArgs(asked.choices?.[0]?.command);
    // The update stands in: the release now running set the project's files up.
    stamp(proj, String(VERSION));
    const carried = run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)], chat).step;
    expect(carried.kind, JSON.stringify(carried)).toBe("print");
    expect(carried.message).toBe(untaken("--take-from"));
    const again = run(NATIVE, proj, ["next", "--update-ai-dlc", "done", ...yes.slice(2)], chat).step;
    expect(again.message ?? "").toContain("already used once");
  });

  test("an unattended run hears the step, never a question nobody is there to answer, and keeps nothing", () => {
    const proj = setUpBy();
    const { step } = run(NATIVE, proj, ["next", "--take-from"], childEnv({ AIDLC_UNATTENDED: "1" }));
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toBe(`Tell the person in one line: ${JSON.stringify(
      `This project was set up with a newer AI-DLC, ${SET_UP}, and this computer has ${VERSION}. To carry on: ` +
        "`aidlc update`, then `aidlc config --harness claude --yes` in this project.",
    )} Then stop.`);
    expect(existsSync(join(proj, "aidlc", ".aidlc-engine", "sessions", "restarts"))).toBe(false);
  });

  // Homebrew owns an install only on macOS and Linux, where its path is absolute as written.
  test.skipIf(process.platform === "win32")("a package manager's install hears the manager's own upgrade", () => {
    const { step } = run(NATIVE, setUpBy(), ["next", "--take-from"], childEnv({ AIDLC_COMPILED_EXECUTABLE: "/opt/homebrew/bin/aidlc" }));
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toContain(
      `This project was set up with a newer AI-DLC, ${SET_UP}, and this computer has ${VERSION} from Homebrew. ` +
        "To carry on: brew upgrade aidlc, then `aidlc config --harness claude --yes` in this project.",
    );
  });

  test("with Claude Code's and Codex's files, the newer folder of the harness this runs in asks", () => {
    const proj = setUpBy();
    stamp(proj, String(VERSION), ".codex", "codex");
    const { step } = run(NATIVE, proj, ["next", "--take-from"]);
    expect(step.kind, JSON.stringify(step)).toBe("ask");
    expect(step.question).toBe(ASK);
  });

  test("a newer folder of another harness beside this one's asks nothing", () => {
    const proj = setUpBy(String(VERSION));
    stamp(proj, SET_UP, ".codex", "codex");
    const { step } = run(NATIVE, proj, ["next", "--take-from"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toBe(untaken("--take-from"));
  });

  test("a harness folder whose stamp cannot be read gets the usual print", () => {
    const proj = setUpBy();
    writeFileSync(join(proj, ".claude", "tools", "data", "aidlc-stamp.json"), "{ not json\n");
    const { step } = run(NATIVE, proj, ["next", "--take-from"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toBe(untaken("--take-from"));
  });

  test("the same flag in a project this build set up gets its usual print, every word", () => {
    const { step } = run(NATIVE, setUpBy(String(VERSION)), ["next", "--take-from"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toBe(untaken("--take-from"));
  });

  test("a copy installed by hand and a pinned project get the usual print", () => {
    const copied = run(COPY, setUpBy(), ["next", "--take-from"]).step;
    expect(copied.kind, JSON.stringify(copied)).toBe("print");
    expect(copied.ask_type).toBeUndefined();
    expect(copied.message ?? "").toStartWith("`next` does not take `--take-from`. If it is your own argument");
    const pinned = setUpBy();
    writeFileSync(join(pinned, ".aidlc-version"), `${VERSION}\n`);
    const { step } = run(NATIVE, pinned, ["next", "--take-from"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.message).toBe(untaken("--take-from"));
  });

  test("a flag-shaped word in the person's own sentence keeps the usual print", () => {
    const { step } = run(NATIVE, setUpBy(), ["next", "which", "parts", "--take-from"]);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.ask_type).toBeUndefined();
    expect(step.message ?? "").toStartWith("`next` does not take `--take-from");
    expect(step.message ?? "").toContain("If it is your own argument");
  });

  test("never at every entry: a plain next, a flag next takes, a reading step and a report ask nothing", () => {
    const proj = setUpBy();
    for (const args of [
      ["next"],
      ["next", "--units"],
      ["next", "--review", "sideways"],
      ["report", "--stage", "domain-design", "--result", "approved"],
    ]) {
      const { step } = run(NATIVE, proj, args);
      expect(step.ask_type, `${args.join(" ")}: ${JSON.stringify(step).slice(0, 400)}`).not.toBe("ai-dlc-update");
      expect(JSON.stringify(step)).not.toContain("This project was set up with a newer AI-DLC");
    }
  });

  test("a newer record beside newer files is asked about as the record", () => {
    const proj = project();
    stamp(proj, SET_UP);
    const { step } = run(NATIVE, proj, ["next", "--", "add a login page"]);
    expect(step.kind, JSON.stringify(step)).toBe("ask");
    expect(step.question).toBe(`${OFFER}${VERSION}. Want me to update AI-DLC now and carry on?`);
    const yes = run(NATIVE, proj, ["next", ...answerArgs(step.choices?.[0]?.command)]).step;
    expect(yes.kind, JSON.stringify(yes)).toBe("print");
    expect(yes.message ?? "").toContain("The person chose to update AI-DLC and carry on.");
  });

  test("a yes once nothing here is newer runs what was kept", () => {
    const proj = project();
    const chat = childEnv({ CLAUDE_CODE_SESSION_ID: randomUUID(), CLAUDE_PID: String(process.pid) });
    const asked = run(NATIVE, proj, ["next", "--", "add a login page"], chat).step;
    expect(asked.kind, JSON.stringify(asked)).toBe("ask");
    // The record reads here now, and no harness folder says a newer release set the project up.
    writeFileSync(seededStateFile(proj), stateWithVersion("9"), "utf-8");
    const carried = run(NATIVE, proj, ["next", ...answerArgs(asked.choices?.[0]?.command)], chat).step;
    expect(carried.message ?? "").not.toContain("The person chose to update AI-DLC");
    expect(carried.narration).toBe("Carrying on with your earlier request.");
  });

  // A one-step bug fix at Code Generation, its plan written and not yet
  // approved, in a project a newer release set up (t-flags-next-does-not-take's
  // own fixture, run here on the native install's tools).
  function planQuestionProject(): string {
    const proj = setUpBy();
    const state = readFileSync(join(FIXTURES_DIR, "state-mid-inception.md"), "utf-8")
      .replace("- **Change Control**: strict (from scope bugfix)", "- **Guard Policy**: strict (set by you)")
      .replace("- **Summary Confirmation**: on (from scope bugfix)", "- **Summary Confirmation**: off (from scope bugfix)")
      .replace("- **Learnings**: on (from scope bugfix)", "- **Learnings**: off (from scope bugfix)")
      .replace("- [-] requirements-analysis ", "- [x] requirements-analysis ")
      .replace("- [ ] code-generation ", "- [-] code-generation ")
      .replace(/^- \*\*Current Stage\*\*:.*$/m, "- **Current Stage**: code-generation")
      .replace(/^- \*\*Lifecycle Phase\*\*:.*$/m, "- **Lifecycle Phase**: CONSTRUCTION")
      .replace("- **Inception**: Active", "- **Inception**: Verified")
      .replace("- **Construction**: Pending", "- **Construction**: Active");
    writeFileSync(seededStateFile(proj), state, "utf-8");
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "todo.ts"), "export const todo = (title: string) => title;\n", "utf-8");
    const requirements = join(seededRecordDir(proj), "inception", "requirements-analysis");
    mkdirSync(requirements, { recursive: true });
    writeFileSync(join(requirements, "requirements.md"), "# Requirements\n\n- FR-1: a blank title is refused.\n", "utf-8");
    const dir = join(seededRecordDir(proj), "construction", "code-generation");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "code-generation-plan.md"),
      "# Code Generation Plan\n\n## Summary\n\n- Builds: the blank-title fix\n- Touches: src/todo.ts\n" +
        "- Tests: 1 regression test\n\n## Steps\n\n- [ ] Step 1: add a failing test for a blank title in `src/todo.test.ts`\n" +
        "- [ ] Step 2: refuse a blank title in `src/todo.ts`\n\n" + renderTestingContract(resolveTestingPosture(proj)), "utf-8");
    writeFileSync(join(dir, "unit-test-instructions.md"), "# Unit Test Instructions\n\nRun `bun test src/todo.test.ts`.\n", "utf-8");
    return proj;
  }

  test("with the plan question open, a flag-shaped word in the person's own sentence keeps every reading", () => {
    const proj = planQuestionProject();
    // One chat asks and answers, as the question is kept for the chat it was put in.
    const chat = childEnv({ AIDLC_SESSION_OVERRIDE: randomUUID(), CLAUDE_PROJECT_DIR: proj, AIDLC_UNATTENDED: "0" });
    const open = run(NATIVE, proj, ["next"], chat).step;
    expect(open.ask_type, JSON.stringify(open).slice(0, 400)).toBe("plan-approval");
    const { step } = run(NATIVE, proj, ["next", "approve", "it", "--plan-aprroval", "off"], chat);
    expect(step.kind, JSON.stringify(step)).toBe("print");
    expect(step.ask_type).toBeUndefined();
    expect(step.message ?? "").toContain("It may be the person's answer to the open Plan Approval question");
    expect(step.message ?? "").toContain("`--plan-aprroval off`");
  });
});

describe("a pin to a release that cannot carry on the work here says so, once", () => {
  // The native install's own module, so the command it names is the one a person types.
  const STATE_UPGRADE = join(NATIVE, "aidlc-state-upgrade.ts");
  const NEWER = (() => {
    const [major, minor, patch] = String(VERSION).split(".").map(Number);
    return `${major}.${minor}.${patch + 1}`;
  })();
  const TAKE_OFF = "To take the pin off, run `aidlc config --unpin`; if the pin was already committed, commit that " +
    "change too and it comes off for everyone on the project.";

  // The sentence the pin command adds after its own, or "none".
  function workLine(proj: string, release: string): string {
    const r = spawnSync(process.execPath, ["-e", `const m = await import(${JSON.stringify(STATE_UPGRADE)}); ` +
      `console.log((await m.newerWorkGoingBackLine(${JSON.stringify(proj)}, ${JSON.stringify(release)})) ?? "none");`], {
      cwd: proj,
      encoding: "utf-8",
      env: childEnv(),
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    return (r.stdout ?? "").trim() || `no line: ${r.stderr ?? ""}`;
  }

  const name = (proj: string): string => `default/${basename(seededRecordDir(proj))}`;

  test("a pin to an earlier stable release names the open work it cannot carry on, once", () => {
    const proj = project("9");
    expect(workLine(proj, "2.10.0")).toBe(
      `But AI-DLC 2.10.0 can't carry on the work already in this project (${name(proj)}), because that work was set ` +
        `up with AI-DLC 2.12 or newer. ${TAKE_OFF}`,
    );
    // A second piece of work set up the same way is named in the same sentence.
    const second = join(dirname(seededRecordDir(proj)), "second-0123456789abcdef");
    mkdirSync(second, { recursive: true });
    writeFileSync(join(second, "aidlc-state.md"), stateWithVersion("9"), "utf-8");
    expect(workLine(proj, "2.10.0")).toBe(
      `But AI-DLC 2.10.0 can't carry on the work already in this project (${name(proj)} and ` +
        `default/second-0123456789abcdef), because that work was set up with AI-DLC 2.12 or newer. ${TAKE_OFF}`,
    );
  });

  test("work finished and selected in this clone is named too", () => {
    const proj = project("9");
    writeFileSync(seededStateFile(proj), stateWithVersion("9").replace("- **Status**: Running", "- **Status**: Completed"), "utf-8");
    expect(workLine(proj, "2.10.0")).toBe(
      `But AI-DLC 2.10.0 can't carry on the work already in this project (${name(proj)}), because that work was set ` +
        `up with AI-DLC 2.12 or newer. ${TAKE_OFF}`,
    );
  });

  test("finished, archived and unreadable work this clone has not selected is not named", () => {
    const proj = project("9");
    const records = dirname(seededRecordDir(proj));
    const add = (dir: string, state: string): void => {
      mkdirSync(join(records, dir), { recursive: true });
      writeFileSync(join(records, dir, "aidlc-state.md"), state, "utf-8");
    };
    add("finished-0123456789abcdef", stateWithVersion("9").replace("- **Status**: Running", "- **Status**: Completed"));
    add("archived-0123456789abcdef", stateWithVersion("9").replace("- **Status**: Running", "- **Status**: Archived"));
    add("unparseable-0123456789abcdef", stateWithVersion("nine"));
    // Listed as running work, but its state is a folder, so the read of it fails.
    mkdirSync(join(records, "unreadable-0123456789abcdef", "aidlc-state.md"), { recursive: true });
    expect(workLine(proj, "2.10.0")).toBe(
      `But AI-DLC 2.10.0 can't carry on the work already in this project (${name(proj)}), because that work was set ` +
        `up with AI-DLC 2.12 or newer. ${TAKE_OFF}`,
    );
  });

  test("a pin to the release running names work a newer AI-DLC set up", () => {
    const proj = project("10");
    expect(workLine(proj, String(VERSION))).toBe(
      `But AI-DLC ${VERSION} can't carry on the work already in this project (${name(proj)}), because that work was ` +
        `set up with a newer AI-DLC. ${TAKE_OFF}`,
    );
  });

  test("work the pinned release reads, an earlier preview, and a release newer than this one say nothing", () => {
    expect(workLine(project("8"), "2.10.0")).toBe("none");
    const proj = project("9");
    // A preview's number cannot say what it reads: previews of a release are numbered below it.
    expect(workLine(proj, "2.11.4-preview.20261001.1")).toBe("none");
    expect(workLine(proj, String(VERSION))).toBe("none");
    expect(workLine(proj, NEWER)).toBe("none");
    expect(workLine(project("10"), NEWER)).toBe("none");
  });
});
