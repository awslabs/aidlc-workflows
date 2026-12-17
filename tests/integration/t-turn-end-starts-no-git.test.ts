// covers: hook:aidlc-continue-workflow
//
// A turn end that needs nothing more from AI-DLC starts no git. At a lead's
// project whose plan is shared across repos, the end of a turn in which the
// person wrote and the agent answered in words, and every turn end of work
// parked where it stands, start no git process (each one a process start a
// slow machine pays for), and the engine's own probe answers that parked work
// is parked. A turn that left the lead's step pending on a run nobody
// attends asks the engine and is handed back. Git processes are counted from
// git's own trace, as gitCallsOf in tests/unit/t-claim-places.test.ts counts
// them: the variable is in the environment the host gives the hook, so a git
// the engine child starts counts.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { hostFor } from "../harness/scope-hosts.ts";
import { AgentStandIn, PersonScript, type ScopeHost, stopVerdict } from "../harness/scope-run.ts";
import { cleanupTeamBuild, GIT_ENV, makePlanHomeWithRemote, run, tempDir, UNIT } from "../harness/team-build.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS * 2);
afterEach(cleanupTeamBuild);

const LET_GO = { blocked: false, reason: "" };

// What a turn end answered, and the git processes it started, by git's own trace on the host's environment.
function turnEnd(host: ScopeHost, stop: () => { blocked: boolean; reason: string } = () => host.stop()) {
  const trace = join(tempDir("turn-end-trace"), "trace.json");
  host.env.GIT_TRACE2_EVENT = trace;
  let verdict: { blocked: boolean; reason: string };
  try {
    verdict = stop();
  } finally {
    delete host.env.GIT_TRACE2_EVENT;
  }
  const started = existsSync(trace) ? readFileSync(trace, "utf-8").split("\n").filter((line) => line.includes('"event":"start"')).length : 0;
  return { verdict, started };
}

// The lead's project on the Claude tree, the plan shared, after the lead's own step.
function leadsProject() {
  const home = makePlanHomeWithRemote();
  cpSync(join(REPO_ROOT, "dist", "claude"), home.dir, { recursive: true, force: false, errorOnExist: false });
  const host = hostFor("claude", home.dir, GIT_ENV);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, { units: ["refunds", "checkout-ui", "reporting"] });
  host.sessionStart("startup");
  person.say("/aidlc");
  agent.next();
  return { home, host, person, agent };
}

describe("a turn end that needs nothing more from AI-DLC starts no git", () => {
  test("the person writes and the agent answers in words: that turn end and the next start no git, read from the marks or a transcript", () => {
    const { host, person } = leadsProject();
    for (const words of ["what is refunds waiting for?", "thanks"]) {
      person.say(words);
      expect(turnEnd(host), words).toEqual({ verdict: LET_GO, started: 0 });
    }
    person.say("and reporting?");
    const transcript = join(tempDir("turn-end-transcript"), "transcript.jsonl");
    writeFileSync(transcript, `${[
      { version: "2.1.296", type: "user", message: { role: "user", content: "and reporting?" } },
      { version: "2.1.296", type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "It waits for refunds." }] } },
    ].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    expect(turnEnd(host, () => stopVerdict(host.hook("continue-workflow", {
      hook_event_name: "Stop", stop_hook_active: false, transcript_path: transcript,
    }).stdout))).toEqual({ verdict: LET_GO, started: 0 });
  });

  test("parked work: the end of the turn the park ran in and of a turn while parked start no git, and the engine's own probe answers that it is parked", () => {
    const { host, person, agent } = leadsProject();
    person.say("/aidlc park");
    expect(agent.must("orchestrate", "park", "--person-asked").kind).toBe("parked");
    expect(turnEnd(host)).toEqual({ verdict: LET_GO, started: 0 });
    person.say("how long can it stay paused?");
    expect(turnEnd(host)).toEqual({ verdict: LET_GO, started: 0 });
    // The engine's own probe, which the hook does not start here, answers that the work is parked.
    const probe = spawnSync(process.execPath, [...host.bunWords().slice(1), `${host.dir}/tools/aidlc-orchestrate.ts`, "next", "--project-dir", host.proj], {
      cwd: host.proj,
      encoding: "utf-8",
      env: { ...host.env, AIDLC_STOP_HOOK_PROBE: "1", AIDLC_SESSION_OVERRIDE: host.session, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" },
    });
    expect(probe.status, probe.stderr).toBe(0);
    expect((JSON.parse(probe.stdout.trim()) as { kind?: string }).kind).toBe("parked");
  });

  test("a turn that left the lead's step pending on a run nobody attends asks the engine and hands the step back", () => {
    const { home, host, person, agent } = leadsProject();
    const assigned = run(UNIT, ["assign", "--here", "refunds", "--person-words", "we build refunds here"], home.dir);
    expect(assigned.status, assigned.out).toBe(0);
    person.say("/aidlc");
    expect(agent.next().kind).toBe("run-stage");
    host.env.AIDLC_UNATTENDED = "1";
    let end: ReturnType<typeof turnEnd>;
    try {
      end = turnEnd(host);
    } finally {
      delete host.env.AIDLC_UNATTENDED;
    }
    expect(end.started).toBeGreaterThan(0);
    expect(end.verdict.blocked).toBe(true);
    expect(end.verdict.reason).toStartWith("AI-DLC is carrying on with");
  });
});
