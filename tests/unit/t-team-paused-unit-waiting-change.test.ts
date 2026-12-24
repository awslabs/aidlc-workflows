// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:park, subcommand:aidlc-unit:propose, subcommand:aidlc-unit:amend
//
// A team's change to a shared input waits for the lead while a Unit the lead
// asked to build here is paused, left in progress when the chat was parked, or
// still being built in the lead's own chat. At the lead's next step the waiting
// change is asked first, and their own step follows once it is answered, the
// paused Unit's question or the Unit's own work, the Unit left as it was.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeHost,
  git,
  hook,
  inSpace,
  makePlanHomeWithRemote,
  next,
  ORCH,
  type PlanHome,
  personsChat,
  personsNext,
  planFrom,
  run,
  STATE,
  UNIT,
} from "../harness/team-build.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const REQUIREMENTS = "inception/requirements-analysis/requirements.md";
const SESSION = "01995000-7a11-7000-8000-000000004470";
const EARLIER_SESSION = "01995000-7a11-7000-8000-000000004469";

// The agent's pause when the chat ends mid-Unit (stage-protocol-construction.md, Unit lifecycle receipts).
function pauseCheckoutUi(dir: string): void {
  const paused = run(STATE, [
    "unit", "pause", "--stage", "functional-design", "--unit", "checkout-ui",
    "--reason", "the chat ended mid-Unit", "--next-action", "Continue Functional Design for unit checkout-ui where it stopped",
  ], dir);
  expect(paused.status, paused.out).toBe(0);
}

// The lead's stop for the day, which the agent parks with no unit pause: the Unit stays in progress.
function parkMidUnit(dir: string): void {
  const chat = personsChat(EARLIER_SESSION);
  expect(hook(dir, chat, { hook_event_name: "UserPromptSubmit", session_id: EARLIER_SESSION, prompt: "Stop here for today" }).status).toBe(0);
  const parked = run(ORCH, ["park", "--person-asked"], dir, chat);
  expect(parked.status, parked.out).toBe(0);
  expect(parked.json?.kind, parked.out).toBe("parked");
}

// The shared plan's home with checkout-ui built here at the lead's word, started
// and then stopped, and a teammate who took refunds in their own clone and
// proposed a change to the requirements.
function stoppedHereWithChangeWaiting(stop: (dir: string) => void): PlanHome {
  const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") };
  const home = makePlanHomeWithRemote({ repos: hosts });
  const here = run(UNIT, ["assign", "--here", "checkout-ui", "--person-words", "build checkout-ui here"], home.dir);
  expect(here.status, here.out).toBe(0);
  const step = next(home.dir);
  expect(`${step.stage}/${step.unit}`, JSON.stringify(step).slice(0, 400)).toBe("functional-design/checkout-ui");
  const started = run(STATE, ["unit", "start", "--stage", "functional-design", "--unit", "checkout-ui"], home.dir);
  expect(started.status, started.out).toBe(0);
  stop(home.dir);
  const alice = cloneOf(home.remote, "alice");
  for (const [name, host] of Object.entries(hosts)) cloneCode(host, alice, name, "alice");
  inSpace(alice, "payments");
  const took = run(UNIT, ["take", "refunds", ...planFrom(home)], alice);
  expect(took.status, took.out).toBe(0);
  const intents = join(alice, "aidlc", "spaces", "payments", "intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
  writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
  const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], alice);
  expect(sent.status, sent.out).toBe(0);
  git(home.dir, ["fetch", "-q", "origin"]);
  return home;
}

// checkout-ui built here at the lead's word and in progress in the lead's own
// chat, which goes on; meanwhile a teammate who took refunds in their own clone
// proposes a change to the requirements. Nothing at the home fetches it by hand.
function inProgressInThisChat(chat: NodeJS.ProcessEnv): PlanHome {
  const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") };
  const home = makePlanHomeWithRemote({ repos: hosts });
  const here = run(UNIT, ["assign", "--here", "checkout-ui", "--person-words", "build checkout-ui here"], home.dir);
  expect(here.status, here.out).toBe(0);
  const step = personsNext(home.dir, chat, SESSION);
  expect(`${step.stage}/${step.unit}`, JSON.stringify(step).slice(0, 400)).toBe("functional-design/checkout-ui");
  const started = run(STATE, ["unit", "start", "--stage", "functional-design", "--unit", "checkout-ui"], home.dir, chat);
  expect(started.status, started.out).toBe(0);
  const alice = cloneOf(home.remote, "alice");
  for (const [name, host] of Object.entries(hosts)) cloneCode(host, alice, name, "alice");
  inSpace(alice, "payments");
  const took = run(UNIT, ["take", "refunds", ...planFrom(home)], alice);
  expect(took.status, took.out).toBe(0);
  const intents = join(alice, "aidlc", "spaces", "payments", "intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
  writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
  const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], alice);
  expect(sent.status, sent.out).toBe(0);
  return home;
}

// A turn of the lead's, as Claude Code's prompt hook records it.
function says(dir: string, chat: NodeJS.ProcessEnv, words: string): void {
  expect(hook(dir, chat, { hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: words }).status).toBe(0);
}

// The lead approves the change in their words, and the agent records it.
function approveTheChange(dir: string, chat: NodeJS.ProcessEnv): void {
  const words = "Approve it, partial refunds are right.";
  says(dir, chat, words);
  const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", words], dir, chat);
  expect(approved.status, approved.out).toBe(0);
}

function expectPausedCheckoutUi(step: Record<string, unknown>): void {
  expect(step.ask_type, JSON.stringify(step).slice(0, 600)).toBe("unit-paused");
  expect(step.unit).toBe("checkout-ui");
}

function expectCheckoutUiWork(step: Record<string, unknown>): void {
  expect(`${step.kind}/${step.stage}/${step.unit}`, JSON.stringify(step).slice(0, 600)).toBe("run-stage/functional-design/checkout-ui");
}

describe("a Unit the lead builds at the home does not hide a team's waiting change", () => {
  test("a Unit the lead asked to build here, paused when the chat ended: the change is asked first, the pause after", () => {
    const home = stoppedHereWithChangeWaiting(pauseCheckoutUi);
    const chat = personsChat(SESSION);
    const first = personsNext(home.dir, chat, SESSION);
    expect(first.ask_type, JSON.stringify(first).slice(0, 600)).toBe("unit-amend");
    approveTheChange(home.dir, chat);
    // The agent's own next step, in the same turn.
    expectPausedCheckoutUi(next(home.dir, chat));
  });

  test("a Unit the lead builds here, left in progress when the chat was parked: the change is asked first, the Unit's own work after", () => {
    const home = stoppedHereWithChangeWaiting(parkMidUnit);
    const chat = personsChat(SESSION);
    // The lead's /aidlc in a new chat names the park; the agent clears it and asks again, as the step says.
    const back = personsNext(home.dir, chat, SESSION);
    expect(JSON.stringify(back)).toContain("unpark");
    const unparked = run(STATE, ["unpark"], home.dir, chat);
    expect(unparked.status, unparked.out).toBe(0);
    const first = next(home.dir, chat);
    expect(first.ask_type, JSON.stringify(first).slice(0, 600)).toBe("unit-amend");
    approveTheChange(home.dir, chat);
    // The agent's own next step, in the same turn: the Unit's Functional Design, still in progress.
    const own = next(home.dir, chat);
    expect(`${own.kind}/${own.stage}/${own.unit}`, JSON.stringify(own).slice(0, 600)).toBe("run-stage/functional-design/checkout-ui");
  });

  test("a Not now to the change brings back the paused question, and the change is not asked again in that chat", () => {
    const home = stoppedHereWithChangeWaiting(pauseCheckoutUi);
    const chat = personsChat(SESSION);
    const first = personsNext(home.dir, chat, SESSION);
    expect(first.ask_type, JSON.stringify(first).slice(0, 600)).toBe("unit-amend");
    says(home.dir, chat, "Not now");
    // The agent's own next step, in the same turn.
    expectPausedCheckoutUi(next(home.dir, chat));
    // The lead's next /aidlc in that chat.
    expectPausedCheckoutUi(personsNext(home.dir, chat, SESSION));
  });

  test("a Unit the lead is building in this very chat when a team's change arrives: the change is asked once, the Unit's own work after the approval", () => {
    const chat = personsChat(SESSION);
    const home = inProgressInThisChat(chat);
    // The lead's message mid-Unit, and the agent's next step after it.
    says(home.dir, chat, "Keep going with checkout-ui.");
    const first = next(home.dir, chat);
    expect(first.ask_type, JSON.stringify(first).slice(0, 600)).toBe("unit-amend");
    approveTheChange(home.dir, chat);
    // The agent's own next step, in the same turn.
    expectCheckoutUiWork(next(home.dir, chat));
  });

  test("a Not now to the change asked mid-Unit in this very chat: the Unit's own work, and the change is not asked again in that chat", () => {
    const chat = personsChat(SESSION);
    const home = inProgressInThisChat(chat);
    says(home.dir, chat, "Keep going with checkout-ui.");
    const first = next(home.dir, chat);
    expect(first.ask_type, JSON.stringify(first).slice(0, 600)).toBe("unit-amend");
    says(home.dir, chat, "Not now");
    // The agent's own next step, in the same turn.
    expectCheckoutUiWork(next(home.dir, chat));
    // The lead's next message in that chat, and the agent's next step after it.
    says(home.dir, chat, "Keep going with checkout-ui.");
    expectCheckoutUiWork(next(home.dir, chat));
  });
});
