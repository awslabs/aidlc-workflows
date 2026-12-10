// Deleting a teammate's build of a team's Unit hands the Unit back to the team
// first, as the one question says, so nobody is left with a Unit taken by a
// build that is gone; a typed --yes does the same, and the result says so.
// The usual way (the build done and pushed, then deleted) asks nothing about
// the Unit. A plan repository out of reach is said, and the yes then leaves
// the Unit taken with the lead's step; the lead opening it again between the
// question and the yes is said before the question is put again.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import { latestMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import {
  cleanupTeamBuild,
  cloneOf,
  codeGenerated,
  codeHost,
  ENV,
  finishBuild,
  inSpace,
  makePlanHomeWithRemote,
  recordAt,
  refundsTaken,
  run,
  UNIT,
  UTILITY,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const CHAT: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "builder-chat" };
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
// The builder's chat as its host names it to the commands its agent runs.
const NAMED: NodeJS.ProcessEnv = { ...CHAT, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };

// The builder's own line in their chat, kept as Claude Code's prompt hook keeps
// it (through the dispatcher, the one process that starts that hook): the
// build's unsaved work is lost for good, so only their own yes deletes it.
function said(dir: string, prompt: string): string {
  const r = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "record-human-turn"], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: CHAT.AIDLC_SESSION_OVERRIDE, cwd: dir, prompt }),
    env: { ...CHAT, CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir, AIDLC_UNATTENDED: "0" },
    encoding: "utf-8",
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  const kept = latestMessage(dir, CHAT.AIDLC_SESSION_OVERRIDE as string);
  expect(kept, `${r.stdout}${r.stderr}`).not.toBeNull();
  return kept?.id as string;
}
// Their own typed `--yes`, then the delete it names, in their chat.
function typedYes(dir: string, record: string): ReturnType<typeof run> {
  said(dir, `/aidlc intent delete ${record} --yes`);
  return run(UTILITY, ["intent", "delete", record, "--yes"], dir, NAMED);
}

function buildIn(dir: string, space: string, unit: string): string {
  const intents = join(dir, "aidlc", "spaces", space, "intents");
  const record = readdirSync(intents).find((name) => name.endsWith(`-${unit}`));
  expect(record, readdirSync(intents).join(", ")).toBeDefined();
  return record as string;
}

// The look the engine asks from: its reasons, its question and what binds a yes.
function lookAt(dir: string, record: string): { reasons: string[]; question: string | null; shown: string } {
  const look = run(UTILITY, ["intent", "delete", record, "--dry-run"], dir, CHAT);
  expect(look.status, look.out).toBe(0);
  return look.json as { reasons: string[]; question: string | null; shown: string };
}

describe("deleting a build of a team's Unit", () => {
  test("its Unit still taken: the one question says deleting hands it back, and the yes hands it back before the build goes", () => {
    const home = makePlanHomeWithRemote({ repos: { app: codeHost("app") } });
    const sam = cloneOf(home.remote, "sam");
    inSpace(sam, "payments");
    const took = run(UNIT, ["take", "refunds", "--plan", home.id8, "--from", Object.values(home.hosts)[0]], sam);
    expect(took.status, took.out).toBe(0);
    const record = buildIn(sam, "payments", "refunds");
    expect(run(UTILITY, ["intent", "archive", record], sam, CHAT).status).toBe(0);
    const look = lookAt(sam, record);
    expect(look.reasons).toContain("R9");
    expect(look.question).toContain(
      "`refunds` is still marked as taken by you in the team's plan at `app`, and deleting your build of it hands it back to the team, so someone else can take it.",
    );
    expect(look.question).not.toContain("I will say how");
    // Their pick of Delete it, as a prose host takes it: their reply in the chat.
    const picked = said(sam, "Delete it");
    const deleted = run(UTILITY, ["intent", "delete", record, "--expect-shown", look.shown, "--message", picked], sam, NAMED);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.stdout).toContain("`refunds` is handed back: it is open in the team's plan at `app` for anyone to take.\n");
    expect(recordAt(home, "refunds")?.json.status).toBe("released");
    expect(existsSync(join(sam, "aidlc", "spaces", "payments", "intents", record))).toBe(false);
  });

  test("in a team's own workspace a typed --yes hands it back too, and the result says so", () => {
    const { home, alice, record } = refundsTaken();
    const dir = basename(record);
    expect(run(UTILITY, ["intent", "archive", dir], alice, CHAT).status).toBe(0);
    const deleted = typedYes(alice, dir);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.stdout).toContain("`refunds` is handed back: it is open in the team's plan at `checkout-api` for anyone to take.\n");
    expect(recordAt(home, "refunds")?.json.status).toBe("released");
  });

  test("the usual way, the build done and pushed and then deleted, asks nothing about the Unit", () => {
    const { alice, record } = refundsTaken();
    codeGenerated(alice, record);
    finishBuild(record);
    const pushed = run(UNIT, ["push"], alice, CHAT);
    expect(pushed.status, pushed.out).toBe(0);
    const dir = basename(record);
    const archived = run(UTILITY, ["intent", "archive", dir], alice, CHAT);
    expect(archived.status, archived.out).toBe(0);
    expect(lookAt(alice, dir).reasons).not.toContain("R9");
    const deleted = typedYes(alice, dir);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.stdout).not.toContain("handed back");
    expect(deleted.stdout).not.toContain("taken by you");
  });

  test("a Unit the lead counted merged by word, with nothing pushed, asks nothing about the Unit and writes nothing on its record", () => {
    const { home, alice, record } = refundsTaken();
    for (const repo of ["checkout-api", "billing"]) {
      const said = run(UNIT, ["merged", "refunds", "--repo", repo, "--person-words", "merged by hand"], home.dir);
      expect(said.status, said.out).toBe(0);
    }
    const dir = basename(record);
    expect(run(UTILITY, ["intent", "archive", dir], alice, CHAT).status).toBe(0);
    expect(lookAt(alice, dir).reasons).not.toContain("R9");
    const deleted = typedYes(alice, dir);
    expect(deleted.status, deleted.out).toBe(0);
    expect(deleted.stdout).not.toContain("handed back");
    expect(recordAt(home, "refunds")?.json.status).toBe("claimed");
  });

  test("the plan's repository out of reach, a build already pushed: this clone's copy says it is not taken, so nothing is asked or said of the Unit", () => {
    const { hosts, alice, record } = refundsTaken();
    codeGenerated(alice, record);
    finishBuild(record);
    const pushed = run(UNIT, ["push"], alice, CHAT);
    expect(pushed.status, pushed.out).toBe(0);
    const dir = basename(record);
    expect(run(UTILITY, ["intent", "archive", dir], alice, CHAT).status).toBe(0);
    const host = hosts["checkout-api"];
    renameSync(host, `${host}-away`);
    try {
      const look = lookAt(alice, dir);
      expect(look.reasons).not.toContain("R9");
      expect(look.reasons).not.toContain("R9u");
      const deleted = typedYes(alice, dir);
      expect(deleted.status, deleted.out).toBe(0);
      expect(deleted.stdout).not.toContain("could not be handed back");
      expect(deleted.stdout).not.toContain("taken by you");
    } finally {
      renameSync(`${host}-away`, host);
    }
  });

  test("the plan's repository out of reach: the question says so, and a yes leaves the Unit taken with the lead's step said", () => {
    const { home, hosts, alice, record } = refundsTaken();
    const dir = basename(record);
    expect(run(UTILITY, ["intent", "archive", dir], alice, CHAT).status).toBe(0);
    const host = hosts["checkout-api"];
    renameSync(host, `${host}-away`);
    try {
      const asked = run(UTILITY, ["intent", "delete", dir], alice, CHAT);
      expect(asked.status).not.toBe(0);
      expect(asked.out).toContain(
        "`refunds` is still marked as taken by you in the team's plan at `checkout-api`, which could not be reached just now (",
      );
      expect(asked.out).toContain(
        "so deleting your build now would leave it taken, and only the lead could open it again. Delete it again once it can be reached, and I will hand it back first.",
      );
      const deleted = typedYes(alice, dir);
      expect(deleted.status, deleted.out).toBe(0);
      expect(deleted.stdout).toContain("`refunds` could not be handed back (");
      expect(deleted.stdout).toContain(
        "so it still shows as taken by you in the team's plan at `checkout-api`. Only the lead can open it again now, with `/aidlc --release refunds` in their project.\n",
      );
    } finally {
      renameSync(`${host}-away`, host);
    }
    expect(recordAt(home, "refunds")?.json.status).toBe("claimed");
  });

  test("the plan's repository going out of reach, or coming back, between the question and the yes is said", () => {
    const { hosts, alice, record } = refundsTaken();
    const dir = basename(record);
    expect(run(UTILITY, ["intent", "archive", dir], alice, CHAT).status).toBe(0);
    const host = hosts["checkout-api"];
    const reached = lookAt(alice, dir);
    renameSync(host, `${host}-away`);
    try {
      const away = run(UTILITY, ["intent", "delete", dir, "--expect-shown", reached.shown], alice, CHAT);
      expect(away.status).not.toBe(0);
      expect(away.out).toContain("changed since you were asked (the team's plan at `checkout-api` could not be reached just now), so I checked it again.");
      const unreached = lookAt(alice, dir);
      renameSync(`${host}-away`, host);
      const back = run(UTILITY, ["intent", "delete", dir, "--expect-shown", unreached.shown], alice, CHAT);
      expect(back.status).not.toBe(0);
      expect(back.out).toContain("changed since you were asked (the team's plan at `checkout-api` can be reached again), so I checked it again.");
    } finally {
      if (existsSync(`${host}-away`)) renameSync(`${host}-away`, host);
    }
    expect(existsSync(join(alice, "aidlc", "spaces", "payments", "intents", dir))).toBe(true);
  });

  test("opened again by the lead between the question and the yes: nothing is deleted, and the change is said", () => {
    const { home, alice, record } = refundsTaken();
    const dir = basename(record);
    expect(run(UTILITY, ["intent", "archive", dir], alice, CHAT).status).toBe(0);
    const look = lookAt(alice, dir);
    expect(look.reasons).toContain("R9");
    expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
    const again = run(UTILITY, ["intent", "delete", dir, "--expect-shown", look.shown], alice, CHAT);
    expect(again.status).not.toBe(0);
    expect(again.out).toContain("changed since you were asked (`refunds` is no longer taken by you), so I checked it again.");
    expect(existsSync(record)).toBe(true);
  });
});
