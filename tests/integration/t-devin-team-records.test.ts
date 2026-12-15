// covers: subcommand:aidlc-unit:take, subcommand:aidlc-unit:push, hook:aidlc-deliver-stage-rules

import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RECORD_DIR, REPO_ROOT } from "../harness/fixtures.ts";
import {
  cleanupTeamBuild, cloneCode, cloneOf, codeGenerated, codeHost, ENV, finishBuild, git, inSpace,
  makeHome, mergeOnHost, next, planWordAt, recordAt, run, sharePlan,
} from "../harness/team-build.ts";
import { asLeadsOwnCheckout } from "../harness/team-unit-merge.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

const projection = join(REPO_ROOT, "dist", "devin");
const tool = (checkout: string, name: string) => join(checkout, ".devin", "tools", `aidlc-${name}.ts`);

afterEach(cleanupTeamBuild);

test("Devin's lead and Unit builder share a plan across independent clones", () => {
  const hosts = { "checkout-api": codeHost("checkout api"), billing: codeHost("billing") };
  const home = makeHome({ repos: hosts });
  const lead = cloneOf(home.remote, "lead");
  const worker = cloneOf(home.remote, "worker");
  for (const checkout of [lead, worker]) {
    cpSync(join(projection, ".devin"), join(checkout, ".devin"), { recursive: true });
    appendFileSync(join(checkout, ".gitignore"), "\n" + readFileSync(join(projection, ".gitignore"), "utf-8"));
    for (const [name, host] of Object.entries(hosts)) cloneCode(host, checkout, name, checkout === worker ? "worker" : "lead");
  }
  writeFileSync(join(lead, "aidlc/spaces/default/intents/active-intent"), `${DEFAULT_RECORD_DIR}\n`);
  appendFileSync(join(lead, "aidlc/spaces/default/memory/project.md"), "\n## Refund transport\n\nCheck the refund contract before writing.\n");
  const owned = run(tool(lead, "state"), ["set-unit-ownership", "team"], lead);
  expect(owned.status, owned.out).toBe(0);
  asLeadsOwnCheckout(lead);
  git(lead, ["add", "aidlc"]);
  git(lead, ["commit", "-qm", "Choose team ownership"]);
  git(lead, ["push", "-q", "origin", "main"]);
  const shared = sharePlan({ dir: lead, remote: home.remote });
  inSpace(worker, "payments");
  const workerOrch = tool(worker, "orchestrate");
  const offered = next(worker, ENV, ["--lead-address", hosts["checkout-api"]], workerOrch);
  expect(offered.ask_type, JSON.stringify(offered)).toBe("unit-take");
  const choice = (offered.choices as Array<{ label: string; command: string }>).find(({ label }) => label === "Start refunds");
  expect(choice?.command).toMatch(/--lead-rules$/);
  const taken = run(tool(worker, "unit"), ["take", "refunds", "--plan", shared.id8, "--from", hosts["checkout-api"], "--lead-rules"], worker);
  expect(taken.status, taken.out).toBe(0);
  expect(recordAt(shared, "refunds")?.json).toMatchObject({ owner: "payments", taken_by: "worker" });

  const stage = next(worker, ENV, [], workerOrch);
  expect(stage.kind, JSON.stringify(stage)).toBe("run-stage");
  expect(stage.rules_in_context).toContain("the lead's rules/project.md");
  const list = next(worker, ENV, ["--units"], workerOrch);
  expect(JSON.stringify(list)).toContain("checkout-ui");
  expect(next(worker, ENV, [], workerOrch).stage).toBe(stage.stage);
  const boardBefore = run(tool(lead, "orchestrate"), ["team-board"], lead);
  expect(boardBefore.status, boardBefore.out).toBe(0);
  expect(boardBefore.out).toContain("refunds");
  expect(boardBefore.out).toContain("worker");

  const dispatch = spawnSync(process.execPath, [join(worker, ".devin/hooks/aidlc-devin-adapter.ts"), "deliver-stage-rules"], {
    cwd: worker, env: { ...ENV, DEVIN_PROJECT_DIR: worker },
    input: JSON.stringify({
      hook_event_name: "PreToolUse", session_id: "devin-team-rules", tool_name: "run_subagent",
      tool_input: { profile: "aidlc-developer-agent", task: `Stage: ${stage.stage_file}` },
    }),
    encoding: "utf-8",
  });
  expect(dispatch.status, dispatch.stderr).toBe(0);
  expect(dispatch.stdout).toContain("Check the refund contract before writing.");

  const intents = join(worker, "aidlc/spaces/payments/intents");
  const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
  codeGenerated(worker, record);
  finishBuild(record);
  const pushed = run(tool(worker, "unit"), ["push"], worker);
  expect(pushed.status, pushed.out).toBe(0);
  mergeOnHost(hosts["checkout-api"], "refunds", "squash");
  mergeOnHost(hosts.billing, "refunds", "merge");
  for (const name of Object.keys(hosts)) {
    const landed = run(tool(lead, "unit"), ["merged", "refunds", "--repo", name, "--person-words", `${name} merged refunds`], lead);
    expect(landed.status, landed.out).toBe(0);
  }
  expect(planWordAt(shared, "refunds")).toMatchObject({ done: true });
  for (const checkout of [lead, worker]) {
    writeFileSync(join(checkout, "aidlc/repos.local.json"), '{"repos":[]}\n');
    expect(git(checkout, ["add", "-n", "-A"])).not.toMatch(/repos\.local\.json|\/\.aidlc-engine\//);
    expect(git(checkout, ["ls-files"])).not.toMatch(/repos\.local\.json|\/\.aidlc-engine\//);
  }
}, NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
