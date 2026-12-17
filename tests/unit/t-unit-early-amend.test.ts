// covers: subcommand:aidlc-unit:propose, subcommand:aidlc-unit:amend, audit:SHARED_INPUT_AMENDED, function:buildClaimNotes, function:latestCompletionBasesFromAudit, function:earlyStartBrought
//
// Starting early and changing a shared input (#2410, item 7). A Unit that waits
// on another can start early on the branches that one pushed, said to change
// before it merges; its team hears once when that Unit is done, with the offer
// to move onto what merged, or turned down. A team proposes a change to an input it was
// approved with; the owner of the shared plan answers once at the home, in
// their own words; an approved change reaches every team building with it as
// a fact on its claim, on every Guard Policy, and the stages that used it read
// as current, so nobody approves anything again. A Unit already done hears it
// with an offer of follow-up work and is never reopened; the lead hears it is
// not rebuilt, and says whether it goes back to its builder or is built here.
// Where a Unit's branch starts is never its build's change: an early start's
// pushed head, and the next Unit's main as the clone fetched it once the
// checkout holds it, after the Unit before merged with a review commit.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import { auditBlockField, readAuditShardEvents, shellArg } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { forgetMessage, readMessage } from "../../dist/claude/.claude/tools/aidlc-message-store.ts";
import { latestCompletionBasesFromAudit } from "../../dist/claude/.claude/tools/aidlc-validity.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import {
  fetchRecords,
  finishBuild,
  cleanupTeamBuild,
  cloneCode,
  cloneOf,
  codeGenerated,
  DEPENDENCIES,
  codeHost,
  ENV,
  git,
  GIT_ENV,
  HOME_RECORD,
  hook,
  inSpace,
  makeHome,
  mergeOnHost,
  next,
  ORCH,
  personsChat,
  personsNext,
  type PlanHome,
  planWordAt,
  recordAt,
  refundsTakenInClone,
  run,
  STATE,
  UNIT,
  takeIn,
  teammateWithLeadsWork,
  planFrom,
  sharePlan,
  finishInception,
  planRefOf,
  recordHostOf,
  tempDir,
} from "../harness/team-build.ts";
import { driveCodeGeneration, type EarlyStart, nextUnitAfterReviewedSquash, outsideTheUnits, recordOf, teammateTakes } from "../harness/early-start.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { addTeamRules } from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupTeamBuild);

const REQUIREMENTS = "inception/requirements-analysis/requirements.md";

// Two Units in the repos the fixtures host, so two teams can each build one.
const TWO_BUILDS_PLAN = `# Unit dependencies

\`\`\`yaml
units:
  - name: refunds
    kind: service
    repos: [checkout-api, billing]
    depends_on: []
  - name: checkout-ui
    kind: ui
    repos: [checkout-api]
    depends_on: []
\`\`\`
`;

// refunds pushed from the payments space; dana's clone with billing and
// checkout-api, ready to take reporting, which waits on refunds and is open.
function refundsPushed(dependencies?: string) {
  const taken = refundsTakenInClone(undefined, dependencies);
  codeGenerated(taken.alice, taken.record);
  expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
  git(taken.home.dir, ["fetch", "-q", "origin"]);
  const dana = cloneOf(taken.home.remote, "dana");
  cloneCode(taken.hosts.billing, dana, "billing", "dana");
  cloneCode(taken.hosts["checkout-api"], dana, "checkout-api", "dana");
  return { ...taken, dana };
}

function notices(step: Record<string, unknown>): string[] {
  return (step.change_notices ?? []) as string[];
}

// `count` commits by `who` on the plan's tip at its own host, each holding the plan as it is, as a later change on
// the plan leaves an earlier change of an input in it.
function planCommitsOnTop(home: PlanHome, who: string, count: number): void {
  const host = Object.values(home.hosts)[0];
  const env = { ...GIT_ENV, GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@example.test`, GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: `${who}@example.test` };
  let tip = git(host, ["rev-parse", planRefOf(home.id8)]);
  const tree = git(host, ["rev-parse", `${tip}^{tree}`]);
  for (let at = 1; at <= count; at++) {
    const made = spawnSync("git", ["commit-tree", tree, "-p", tip, "-m", `note ${at}`], { cwd: host, encoding: "utf-8", env });
    expect(made.status, made.stderr).toBe(0);
    tip = made.stdout.trim();
  }
  git(host, ["update-ref", planRefOf(home.id8), tip]);
}

// The lead's own change to a shared input: they say it in their chat (its prompt hook keeps the message), and on
// their word the agent runs the one step with no Unit and no answer.
const LEAD_CHAT = "lead-own-change";
function leadSays(dir: string, words: string): string {
  const said = hook(dir, personsChat(LEAD_CHAT), { hook_event_name: "UserPromptSubmit", session_id: LEAD_CHAT, prompt: words });
  expect(said.status, said.out).toBe(0);
  const turn = readAuditShardEvents(dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Session") === LEAD_CHAT);
  return auditBlockField(turn?.block ?? "", "Message Id") ?? "";
}
const leadsOwnChange = (dir: string, input: string, words: string, file?: string) =>
  run(UNIT, ["amend", "--input", input, ...(file === undefined ? [] : ["--file", file]), "--person-words", words], dir, personsChat(LEAD_CHAT));
const amendedRows = (dir: string) => readAuditShardEvents(dir).filter((row) => row.event === "SHARED_INPUT_AMENDED");

// The agent's own file tool writing `text` to `file` in the lead's chat, handed to the write hook after it as the
// host hands it: the edit row the lead's own form reads. Run as the host runs the hook and counted over every shard,
// so a clone with a shard of its own (a checkout that does not lead the work) gets its row too;
// recordArtifactWriteViaHook counts the fixture's one shard, which a clone never writes.
function agentWrites(dir: string, file: string, text: string): void {
  writeFileSync(file, text);
  const edits = (): number => readAuditShardEvents(dir).filter((row) => row.event === "ARTIFACT_UPDATED").length;
  const before = edits();
  const wrote = spawnSync(process.execPath, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "write-audit-log"], {
    cwd: dir,
    encoding: "utf-8",
    env: { ...personsChat(LEAD_CHAT), CLAUDE_PROJECT_DIR: dir, AIDLC_PROJECT_DIR: dir },
    input: JSON.stringify({ cwd: dir, session_id: LEAD_CHAT, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: file } }),
  });
  expect(wrote.status, `${wrote.stdout}${wrote.stderr}`).toBe(0);
  expect(edits(), `no edit row for ${file}`).toBe(before + 1);
}

// Messages and rows keep whole seconds: a step of a second and a little more puts what comes next in a later one.
const stepASecond = (): void => Bun.sleepSync(1100);

// When a message of the lead's was sent, as the store keeps it and the agent's step names it.
const sentAt = (dir: string, id: string): string => readMessage(dir, id)?.at ?? "";

// A message of the lead's kept as sent in `second`, a row's own stamp: a case that ties a message to a second sets
// the tie here, since two hooks on a loaded box can fall either side of one second of the clock however often a
// case tries. The store keeps its time before the prompt hook writes the turn row, so a second no later than that
// row's is one the hook could have kept.
function sentInSecond(dir: string, id: string, second: string): void {
  const record = join(dir, "aidlc", ".aidlc-engine", "sessions", "messages", `${id}.json`);
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf-8")), at: second }));
  expect(sentAt(dir, id)).toBe(second);
}

// The same command again, as the Unit tool rebuilds it from the words it ran with (sameCommand): this tree's Unit
// command, each word quoted as a POSIX shell reads it, the project folder `run` adds last, then the message named.
const UNIT_TOOL = withCopyLaunchOptions("bun .claude/tools/aidlc-unit.ts");
const againOf = (dir: string, args: string[], message?: string): string =>
  [UNIT_TOOL, ...[...args, "--project-dir", dir].map(shellArg), ...(message === undefined ? [] : ["--message", shellArg(message)])].join(" ");

// The lead's line on a hold of their own change: how many lines the new text has against the text on the plan (`onPlan`
// null: the plan has none of it yet), what a yes does, for the Units that would hear it as the send line names them,
// then the file their next word sends, last and with no full stop so a click or a copy takes the path only. Only the
// first count says "line". A name ending in "s" takes the plural, as the send line's does.
const heldLine = (name: string, units: string, file: string, lines: number, onPlan: number | null): string => {
  const to = units === "" ? "" : `, for ${units}`;
  const has = `${lines} ${lines === 1 ? "line" : "lines"}`;
  return name.endsWith("s")
    ? `The new ${name} are written and not sent yet, so you can read them first: they have ${has}, and ` +
      (onPlan === null ? `there are none on the plan yet. Say yes and they go on the plan${to}` :
        `the ones on the plan have ${onPlan}. Say yes and they replace the ones on the plan${to}`) +
      `, or say what to change. They are in ${file}`
    : `The new ${name} is written and not sent yet, so you can read it first: it has ${has}, and ` +
      (onPlan === null ? `there is none on the plan yet. Say yes and it goes on the plan${to}` :
        `the one on the plan has ${onPlan}. Say yes and it replaces the one on the plan${to}`) +
      `, or say what to change. It is in ${file}`;
};

// The request file the team note names for the lead's own form (unitWordsArg), holding the lead's words as the agent
// writes them there: a hold keeps it for the same command again.
const AMEND_REQUEST = "aidlc/.aidlc-engine/request-text/unit-amend.txt";
function wordsInFile(dir: string, words: string): string[] {
  mkdirSync(join(dir, "aidlc", ".aidlc-engine", "request-text"), { recursive: true });
  writeFileSync(join(dir, ...AMEND_REQUEST.split("/")), `${words}\n`);
  return ["--request-file", AMEND_REQUEST];
}

describe("starting early", () => {
  // The own-rules row's take as a POSIX shell reads its printed words (each
  // single-quoted one is one word), for `unit`, from dana's board in a space of
  // her own: the lead shared practices, so the row is offered.
  function ownRulesRowTake(): { dana: string; take: (unit: string) => ReturnType<typeof run> } {
    const taken = refundsTakenInClone();
    const practices = join(taken.home.dir, "aidlc", "spaces", "default", "memory", "team.md");
    writeFileSync(practices, readFileSync(practices, "utf-8").replace("## Testing Posture\n", "## Testing Posture\nTest first for the refund amount.\n"));
    git(taken.home.dir, ["add", "-A"]);
    git(taken.home.dir, ["commit", "-q", "-m", "the lead's practices"]);
    git(taken.home.dir, ["push", "-q", "origin", "main"]);
    expect(run(UNIT, ["share", "--plan"], taken.home.dir).status).toBe(0);
    codeGenerated(taken.alice, taken.record);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    const dana = cloneOf(taken.home.remote, "dana");
    cloneCode(taken.hosts.billing, dana, "billing", "dana");
    inSpace(dana, "data");
    const own = (next(dana).choices as Array<{ label: string; command: string }>)
      .find((choice) => choice.label === "Start one under your team's own rules only");
    expect(own).toBeDefined();
    return {
      dana,
      take: (unit) => run(UNIT, own!.command.replace(/^.*aidlc-unit\.ts /, "").replace("'<the Unit>'", unit)
        .split(" ").filter(Boolean).map((word) => word.replace(/^'(.*)'$/, "$1")), dana),
    };
  }

  // The row prints its take with --early and asks which Unit; named a Unit
  // already theirs and built here, off its branch, it is that Unit's early take
  // again: carried on, and put on its branch.
  test("the own-rules row's take, given a Unit already theirs that they left the branch of, carries it on and puts them on its branch", () => {
    const { dana, take } = ownRulesRowTake();
    expect(take("reporting").status).toBe(0);
    const billing = join(dana, "billing");
    expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
    git(billing, ["switch", "-q", "main"]);
    const again = take("reporting");
    expect(again.status, again.out).toBe(0);
    expect(String(again.json?.notice)).toBe("Carrying on reporting, your build in the data space. You are on branch reporting in billing now.");
    expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
  });

  test("an early start in two repositories kept by a file of theirs in one names that repository there, and switches the other", () => {
    const { dana, home } = refundsPushed(DEPENDENCIES.replace("repos: [billing]\n    depends_on: [refunds]", "repos: [checkout-api, billing]\n    depends_on: [refunds]"));
    const billing = join(dana, "billing");
    writeFileSync(join(billing, ".git", "info", "exclude"), "lib/refund.ts\n", { flag: "a" });
    mkdirSync(join(billing, "lib"), { recursive: true });
    writeFileSync(join(billing, "lib", "refund.ts"), "// dana's own scratch\n");
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    const notice = String(took.json?.notice);
    expect(notice).toContain("You are on branch reporting in checkout-api now.");
    expect(notice).toContain("I've kept you on main for now: switching to reporting in billing would overwrite your own file lib/refund.ts. " +
      "Move or rename it, then tell me and I'll switch you.");
    expect(git(billing, ["branch", "--show-current"])).toBe("main");
    expect(readFileSync(join(billing, "lib", "refund.ts"), "utf-8")).toBe("// dana's own scratch\n");
    expect(git(join(dana, "checkout-api"), ["branch", "--show-current"])).toBe("reporting");
  });

  // A live run on Claude Code: a teammate whose Units could only start early
  // picked the own-rules row, then a Unit, and the take refused it as not
  // ready and asked whether to start it early: a third question.
  test("under the team's own rules only, a Unit that can only start early starts early from the one row", () => {
    const taken = refundsTakenInClone();
    const practices = join(taken.home.dir, "aidlc", "spaces", "default", "memory", "team.md");
    writeFileSync(practices, readFileSync(practices, "utf-8").replace("## Testing Posture\n", "## Testing Posture\nTest first for the refund amount.\n"));
    git(taken.home.dir, ["add", "-A"]);
    git(taken.home.dir, ["commit", "-q", "-m", "the lead's practices"]);
    git(taken.home.dir, ["push", "-q", "origin", "main"]);
    // The lead shares the plan again, with the practices in it.
    expect(run(UNIT, ["share", "--plan"], taken.home.dir).status).toBe(0);
    codeGenerated(taken.alice, taken.record);
    expect(run(UNIT, ["push"], taken.alice).status).toBe(0);
    const dana = cloneOf(taken.home.remote, "dana");
    cloneCode(taken.hosts.billing, dana, "billing", "dana");
    // From a space of their own: a build in the lead's own space follows the lead's rules, with no choice to put.
    inSpace(dana, "data");
    const ask = next(dana);
    const choices = ask.choices as Array<{ label: string; command: string }>;
    const own = choices.find((choice) => choice.label === "Start one under your team's own rules only");
    expect(own, choices.map((choice) => choice.label).join(" | ")).toBeDefined();
    expect(own!.command).toContain(" --early");
    expect(own!.command).not.toContain("--team");
    // As a POSIX shell reads the printed words: each single-quoted one is one word.
    const took = run(UNIT, own!.command.replace(/^.*aidlc-unit\.ts /, "").replace("'<the Unit>'", "reporting")
      .split(" ").filter(Boolean).map((word) => word.replace(/^'(.*)'$/, "$1")), dana);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain("It starts early on the pushed branch of refunds in billing.");
  });

  test("a waiting Unit whose dependency pushed is offered early, and starts on its branch", () => {
    const { dana, hosts, home } = refundsPushed();
    const ask = next(dana);
    const labels = (ask.choices as Array<{ label: string; command: string }>).map((choice) => choice.label);
    // reporting is open: one start, early, for whoever takes it.
    expect(labels.filter((label) => label.startsWith("Start reporting")), JSON.stringify(ask)).toEqual(["Start reporting early"]);
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain(
      "It starts early on the pushed branch of refunds in billing. It may still change before it merges.",
    );
    expect(git(join(dana, "billing"), ["branch", "--show-current"])).toBe("reporting");
    expect(git(join(dana, "billing"), ["rev-parse", "HEAD"])).toBe(git(hosts.billing, ["rev-parse", "refunds"]));
    // The home's board shows it started early.
    expect(String(next(home.dir).narration)).toMatch(/- reporting, data space: building early on refunds since \d{1,2} [A-Z][a-z]{2}, taken by dana/);
  });

  // An early start's branch starts at another team's pushed branch: tracking
  // it, a plain git push before AI-DLC's own (which sets the Unit's upstream)
  // was refused, or with push.default=upstream went onto that team's branch.
  test("an early start's branch tracks nothing: a plain git push never lands on the dependency's branch", () => {
    const { dana, hosts, home } = refundsPushed();
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    const billing = join(dana, "billing");
    expect(git(billing, ["branch", "--show-current"])).toBe("reporting");
    const refundsTip = git(hosts.billing, ["rev-parse", "refunds"]);
    writeFileSync(join(billing, "reporting.ts"), "export const reporting = 1;\n");
    git(billing, ["add", "-A"]);
    git(billing, ["commit", "-q", "-m", "reporting"]);
    // Stock git, then push.default=upstream in this repo's own config.
    spawnSync("git", ["push"], { cwd: billing, env: GIT_ENV });
    git(billing, ["config", "push.default", "upstream"]);
    spawnSync("git", ["push"], { cwd: billing, env: GIT_ENV });
    expect(git(hosts.billing, ["rev-parse", "refunds"])).toBe(refundsTip);
    expect(spawnSync("git", ["rev-parse", "--abbrev-ref", "@{u}"], { cwd: billing, env: GIT_ENV }).status).not.toBe(0);
  });

  // A live run (x2783-s4b, data team, its own uncommitted edit in billing): "Start reporting early for data" put
  // checkout-api, a repo reporting does not list, on a new branch at refunds' head.
  test("an early start touches only the Unit's own repos: a repo the Unit does not list is left as it is", () => {
    const { dana, home } = refundsPushed();
    writeFileSync(join(dana, "billing", "README.md"), "# billing\n\nTheir own note.\n");
    const apiBefore = git(join(dana, "checkout-api"), ["rev-parse", "HEAD"]);
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    const notice = String(took.json?.notice);
    expect(notice).toContain("It starts early on the pushed branch of refunds in billing.");
    expect(notice).toContain("Branch reporting in billing starts there; your uncommitted changes kept you on your branch");
    expect(notice).not.toContain("checkout-api");
    expect(git(join(dana, "checkout-api"), ["branch", "--show-current"])).toBe("main");
    expect(git(join(dana, "checkout-api"), ["rev-parse", "HEAD"])).toBe(apiBefore);
    expect(git(join(dana, "checkout-api"), ["branch", "--list", "reporting"])).toBe("");
    const early = (recordAt(home, "reporting")?.json ?? {}) as { early_on?: Array<{ repos: Array<{ repo: string }> }> };
    expect(early.early_on?.flatMap((dep) => dep.repos.map((repo) => repo.repo))).toEqual(["billing"]);
  });

  test("an early start whose dependency changed none of the Unit's repos switches nothing, says so, and a turn-down of it says nothing of a branch", () => {
    const { home, dana } = refundsPushed(DEPENDENCIES.replace("repos: [billing]\n    depends_on: [refunds]", "repos: [ledger]\n    depends_on: [refunds]"));
    const took = takeIn("data", ["reporting", ...planFrom(home), "--early"], dana);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain(
      "It starts early, before refunds is done; refunds changed none of reporting's repos, so nothing here was switched.",
    );
    for (const repo of ["billing", "checkout-api"]) expect(git(join(dana, repo), ["branch", "--show-current"]), repo).toBe("main");
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "needs the ledger"], home.dir).status).toBe(0);
    fetchRecords(dana);
    expect(JSON.stringify(notices(next(dana)))).not.toContain("started on its branch");
  });

  test("without the dependency pushed, the Unit waits, and the line says when it opens", () => {
    const taken = refundsTakenInClone();
    const dana = cloneOf(taken.home.remote, "dana");
    const early = run(UNIT, ["take", "reporting", ...planFrom(taken.home), "--early"], dana);
    expect(early.status).not.toBe(0);
    expect(early.out).toContain("reporting waits on refunds, which is not done yet. It opens once it is done, or can start early once refunds is pushed.");
  });

  // A live run: data, building early on refunds' branch, heard refunds was
  // merged only after its own push, since its chat stayed in one stage.
  test("the early team's next step hears its dependency's merge in the same stage, with no fetch by hand", () => {
    const { home, hosts, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "dana-chat" };
    expect(next(dana, chat).kind).toBe("run-stage");
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const step = next(dana, chat);
    expect(step.ask_type, JSON.stringify(step).slice(0, 400)).toBe("unit-move-onto");
  });

  test("the early team hears once when its dependency is done, with the offer to move onto what merged, and keeps its work", () => {
    const { home, hosts, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    fetchRecords(dana);
    const step = next(dana, ENV, [], ORCH, { lookAgain: false });
    expect(step.ask_type, JSON.stringify(step)).toBe("unit-move-onto");
    expect(step.question).toBe("refunds is merged into main. Do you want me to move reporting onto main now? I'd move it now, so " +
      "reporting is built on what is merged instead of refunds's branch.");
    expect(next(dana).kind).toBe("run-stage");
    expect(git(join(dana, "billing"), ["branch", "--show-current"])).toBe("reporting");
  });

  // A tester's run: an early Unit merged itself was still offered the move onto main once its dependency merged.
  test("once the early Unit is done itself, its dependency's merge brings no offer to move it, and a move asked for moves nothing", () => {
    const { home, hosts, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    const record = recordOf(dana, "data", "reporting");
    mkdirSync(join(dana, "billing", "lib"), { recursive: true });
    writeFileSync(join(dana, "billing", "lib", "report.ts"), "export const report = 1;\n");
    const stage = join(record, "construction", "reporting", "code-generation");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, "source-manifest.json"),
      `${JSON.stringify({ stage: "code-generation", unit: "reporting", version: 1, writes: [{ repo: "billing", path: "lib/report.ts" }] })}\n`);
    writeFileSync(join(stage, "code-summary.md"), "# Code summary\n\nReporting.\n");
    finishBuild(record);
    const chat: NodeJS.ProcessEnv = { ...ENV, AIDLC_SESSION_OVERRIDE: "dana-chat" };
    expect(run(UNIT, ["push"], dana, chat).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "merge");
    mergeOnHost(hosts.billing, "reporting", "squash");
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(planWordAt(home, "reporting")).toMatchObject({ done: true });
    fetchRecords(dana);
    const steps = [next(dana, chat), next(dana, chat), next(dana, chat)];
    expect(steps.map((step) => step.ask_type ?? step.kind), JSON.stringify(steps.map((step) => step.question))).not.toContain("unit-move-onto");
    const tip = git(join(dana, "billing"), ["rev-parse", "reporting"]);
    const moved = run(UNIT, ["rebase"], dana, chat);
    expect(moved.status, moved.out).toBe(0);
    expect(moved.json?.moved).toBe(false);
    expect(git(join(dana, "billing"), ["rev-parse", "reporting"])).toBe(tip);
  });

  test("the early team hears once when its dependency is turned down, and nothing else changes", () => {
    const { home, dana } = refundsPushed();
    expect(takeIn("data", ["reporting", ...planFrom(home), "--early"], dana).status).toBe(0);
    expect(run(UNIT, ["turned-down", "refunds", "--repo", "billing", "--person-words", "needs the ledger"], home.dir).status).toBe(0);
    fetchRecords(dana);
    const step = next(dana);
    expect(notices(step)).toContain(
      "refunds was turned down by the lead; reporting started on its branch. Nothing else changes: wait for it, or rebase when you are ready.",
    );
    expect(step.kind).toBe("run-stage");
  });
});

// An early start on a Unit built to its end: what that Unit's pushed branch
// brought is where this Unit's branch started, never a change outside the
// Units, whether the take switched or the person did later, and whatever the
// gate rhythm. Read by content at the head the take recorded, so the build's
// own change to one of those files is said, and so is the person's own
// uncommitted work the take recorded, whatever undoes it.
describe("an early start's Code Generation gate, its dependency built to its end", () => {
  const notes = (build: EarlyStart) => () => writeFileSync(join(build.code, "NOTES.md"), "mine\n");

  test("names only the person's own file, switched at the take or by the person later", () => {
    for (const uncommitted of [false, true]) {
      const build = teammateTakes({ early: true, uncommitted });
      // Switched later: the take kept them on their branch; they switch when ready, carrying their own change.
      if (uncommitted) git(build.code, ["switch", "-q", build.unit]);
      const ran = driveCodeGeneration(build, notes(build));
      expect(ran.refusal, `uncommitted ${uncommitted}`).toBeNull();
      expect(outsideTheUnits(ran), `uncommitted ${uncommitted}`).toBe("These files changed outside any unit's work in Code Generation: NOTES.md. Kept them.");
      expect(ran.plans.flat().join(" "), `uncommitted ${uncommitted}`).not.toContain("refunds");
    }
  });

  test("under strict, with nothing of theirs outside the Units, completes at the Unit's end and after every stage", () => {
    for (const rhythm of ["unit-end", "per-stage"] as const) {
      const build = teammateTakes({ early: true, rhythm, policy: "strict", uncommitted: rhythm === "per-stage" });
      if (rhythm === "per-stage") git(build.code, ["switch", "-q", build.unit]);
      const ran = driveCodeGeneration(build);
      expect(ran.refusal, rhythm).toBeNull();
      expect(ran.end?.ask_type, rhythm).toBe("unit-push");
    }
  });

  test("the build's own change to a dependency's file is said, and so is the person's own uncommitted work it undoes", () => {
    const build = teammateTakes({ early: true, uncommitted: true });
    git(build.code, ["switch", "-q", build.unit]);
    const ran = driveCodeGeneration(build, () => {
      notes(build)();
      writeFileSync(join(build.code, "src", "refunds.ts"), "export const built = \"changed by reporting\";\n");
      git(build.code, ["checkout", "--", "PERSONAL.md"]);
      unlinkSync(join(build.code, "SCRATCH.md"));
    });
    expect(outsideTheUnits(ran)).toBe(
      "These files changed outside any unit's work in Code Generation: NOTES.md, PERSONAL.md, SCRATCH.md, src/refunds.ts. Kept them.",
    );
  });

  test("after the move onto what merged, a squash of the dependency, only the person's own file", () => {
    const build = teammateTakes({ early: true });
    mergeOnHost(build.home.remote, "refunds", "squash");
    next(build.home.dir);
    fetchRecords(build.dana);
    const moved = run(UNIT, ["rebase"], build.dana);
    expect(moved.status, moved.out).toBe(0);
    expect(spawnSync("git", ["merge-base", "--is-ancestor", "refs/remotes/origin/refunds", "HEAD"], { cwd: build.dana }).status).not.toBe(0);
    const ran = driveCodeGeneration(build, notes(build));
    expect(outsideTheUnits(ran)).toBe("These files changed outside any unit's work in Code Generation: NOTES.md. Kept them.");
  });

  // A known limit, pinned so a change that closes it turns this case: when the
  // stage's start record comes after the take's switch (Units that start at
  // Functional Design), a file of the person's own made after the take and
  // before Code Generation started, which the build then deletes, reads as
  // absent from the dependency's head too, and is not named.
  test("a file of the person's own made after the take and before Code Generation started, deleted by the build, is not named", () => {
    const build = teammateTakes({ early: true, functionalDesignFirst: true });
    writeFileSync(join(build.code, "DRAFT.md"), "mine, after the take\n");
    const ran = driveCodeGeneration(build, () => {
      notes(build)();
      unlinkSync(join(build.code, "DRAFT.md"));
    });
    expect(outsideTheUnits(ran)).toBe("These files changed outside any unit's work in Code Generation: NOTES.md. Kept them.");
  });

  test("code repositories of their own: the person's own commit the switch left behind is not named", () => {
    const build = teammateTakes({ early: true, repos: true, rhythm: "unit-end" });
    const ran = driveCodeGeneration(build, notes(build));
    expect(outsideTheUnits(ran)).toBe("These files changed outside any unit's work in Code Generation: billing/NOTES.md. Kept them.");
  });
});

// The next Unit in a clone whose last Unit merged with a review commit the
// builder never pulled: once the checkout is on main as this clone fetched it
// (their agent's work branch, or their own pull), main's version of that file
// is where the Unit's branch starts, never a change of theirs.
describe("the next Unit's Code Generation after the one before merged with a review commit", () => {
  const ontoMain = (build: EarlyStart): void => {
    git(build.code, ["fetch", "-q", "origin"]);
    git(build.code, ["switch", "-q", "-c", "work", "origin/main"]);
  };
  const said = (ran: ReturnType<typeof driveCodeGeneration>) => ({
    plan: ran.plans.flat().filter((line) => line.startsWith("Already changed before you approved")),
    gate: outsideTheUnits(ran),
  });

  const notes = (build: EarlyStart): void => writeFileSync(join(build.code, "NOTES.md"), "mine\n");
  const outside = (files: string): string => `These files changed outside any unit's work in Code Generation: ${files}. Kept them.`;

  test("after the move onto main, neither the code plan nor the gate names the reviewer's change", () => {
    const build = nextUnitAfterReviewedSquash();
    ontoMain(build);
    const ran = driveCodeGeneration(build);
    expect(ran.refusal).toBeNull();
    expect(said(ran)).toEqual({ plan: [], gate: null });
  });

  test("a file of theirs after the move, and the build's own change to the reviewer's file, are still said", () => {
    const build = nextUnitAfterReviewedSquash();
    ontoMain(build);
    notes(build);
    const ran = driveCodeGeneration(build, () => writeFileSync(join(build.code, "src", "refunds.ts"), "export const refunds = (): number => 44;\n"));
    expect(said(ran)).toEqual({ plan: ["Already changed before you approved: NOTES.md."], gate: outside("NOTES.md, src/refunds.ts") });
  });

  test("their own uncommitted change the take recorded, put back by the build to main's version, is still said", () => {
    const build = nextUnitAfterReviewedSquash({ beforeTake: (code) => writeFileSync(join(code, "README.md"), "# checkout\n\nmine.\n") });
    ontoMain(build);
    const ran = driveCodeGeneration(build, () => git(build.code, ["checkout", "--", "README.md"]));
    expect(said(ran)).toEqual({ plan: [], gate: outside("README.md") });
  });

  test("a commit of theirs on main, put back by the build to main's version, is still said", () => {
    const build = nextUnitAfterReviewedSquash({
      beforeTake: (code) => {
        git(code, ["fetch", "-q", "origin"]);
        git(code, ["switch", "-q", "-c", "mine", "origin/main"]);
        writeFileSync(join(code, "README.md"), "# checkout\n\nmine.\n");
        git(code, ["commit", "-q", "-am", "mine"]);
      },
    });
    const ran = driveCodeGeneration(build, () => git(build.code, ["checkout", "origin/main", "--", "README.md"]));
    expect(said(ran)).toEqual({ plan: [], gate: outside("README.md") });
  });

  test("under strict, the moved file lets the gate through, and a file of theirs still stops it", () => {
    const build = nextUnitAfterReviewedSquash({ policy: "strict" });
    ontoMain(build);
    const ran = driveCodeGeneration(build);
    expect(ran.refusal).toBeNull();
    expect(ran.end?.ask_type).toBe("unit-push");
    const stray = nextUnitAfterReviewedSquash({ policy: "strict" });
    ontoMain(stray);
    const stopped = driveCodeGeneration(stray, () => notes(stray));
    expect(stopped.refusal).toContain("no Unit's review covers (NOTES.md)");
  });

  test("with main's fetched copy gone after the move, the reviewer's change is said as before", () => {
    const build = nextUnitAfterReviewedSquash();
    ontoMain(build);
    git(build.code, ["update-ref", "-d", "refs/remotes/origin/main"]);
    const ran = driveCodeGeneration(build);
    expect(said(ran)).toEqual({ plan: ["Already changed before you approved: src/refunds.ts."], gate: outside("src/refunds.ts") });
  });

  test("in a code repository of its own, the reviewer's change is not named either", () => {
    const build = nextUnitAfterReviewedSquash({ repos: true });
    ontoMain(build);
    const ran = driveCodeGeneration(build);
    expect(ran.refusal).toBeNull();
    expect(said(ran)).toEqual({ plan: [], gate: null });
  });

  // A known limit, pinned so a change that closes it turns this case: Units
  // that start at Functional Design record Code Generation's start after the
  // take, so a tracked file of theirs edited by hand after the take and before
  // Code Generation, which the build puts back to main's version, reads as
  // main's and is not named.
  test("a hand edit made after the take and before Code Generation, put back by the build to main's version, is not named", () => {
    const build = nextUnitAfterReviewedSquash({ functionalDesignFirst: true });
    ontoMain(build);
    writeFileSync(join(build.code, "README.md"), "# checkout\n\nmine, after the take.\n");
    const ran = driveCodeGeneration(build, () => {
      notes(build);
      git(build.code, ["checkout", "--", "README.md"]);
    });
    expect(outsideTheUnits(ran)).toBe(outside("NOTES.md"));
  });
});

describe("a change to a shared input", () => {
  function proposed() {
    const taken = refundsTakenInClone();
    const copy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], taken.alice);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe(
      "Your change to the requirements is on refunds's record in checkout-api. AI-DLC sends no notice of it. " +
        "I'm carrying on with your version here until the lead decides.",
    );
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    return taken;
  }

  // A live run (S4 12): the team's second change to the same input reached the
  // lead with the first change's text beside it, so the lead decided on words
  // that were not the change asked.
  test("a second change to the same input is asked about with its own text, never the first's", () => {
    const { home, alice, record } = proposed();
    // The first change is asked about, and the lead answers it.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n");
    // A proposal's time is kept to the second, and a person's second change
    // comes seconds after the lead's answer: the test's own run is faster.
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "one currency only"], alice).status).toBe(0);
    fetchRecords(home.dir);
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 400)).toBe("unit-amend");
    expect(String(ask.question)).toContain('("one currency only")');
    const at = /Their version is at (\S+)\./.exec(String(ask.question))?.[1];
    expect(at, String(ask.question)).toBeString();
    expect(readFileSync(join(home.dir, at!), "utf-8")).toContain("in one currency only");
  });

  // The fork leg (P4): the team's change was approved and its copy took it; a
  // second edit of the same input was written over at the next look with no
  // word, and never offered to send.
  test("a second edit of an input whose first change was approved stays as the team left it, and is offered to send", () => {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir).status).toBe(0);
    // Her look hears the answer, and her copy holds the approved text.
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const edit = "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n";
    writeFileSync(copy, edit);
    const step = next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(edit);
    expect(step.ask_type, JSON.stringify(step).slice(0, 400)).toBe("unit-propose");
    expect(String(step.question)).toContain("You changed the requirements here.");
  });

  // The fork leg (the swapped round): a second approved change to the same
  // input was never said in the chat that had heard the first one's answer.
  test("a second change to the same input approved: its answer is heard in the chat that heard the first", () => {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const chat = personsChat("alice-chat");
    const approved = "The lead approved your change to the requirements.";
    expect(notices(personsNext(alice, chat, "alice-chat"))).toContain(approved);
    expect(notices(personsNext(alice, chat, "alice-chat"))).not.toContain(approved);
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "one currency only"], alice).status).toBe(0);
    fetchRecords(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, one currency" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, one currency"], home.dir).status).toBe(0);
    fetchRecords(alice);
    expect(notices(personsNext(alice, chat, "alice-chat"))).toContain(approved);
    expect(notices(personsNext(alice, chat, "alice-chat"))).not.toContain(approved);
    // A new chat hears the past answers once, as before: one line for the same words.
    const later = personsChat("alice-later");
    expect(notices(personsNext(alice, later, "alice-later")).filter((line) => line === approved)).toHaveLength(1);
    expect(notices(personsNext(alice, later, "alice-later"))).not.toContain(approved);
  });

  // The same flag: after her change was answered she edited the input again
  // and did not send it; a later change of the lead's wrote over her edit.
  test("an unsent edit after her change was answered stays when the lead changes the input, with the new version beside it", () => {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "not now, full refunds only" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "full refunds only"], home.dir).status).toBe(0);
    fetchRecords(alice);
    next(alice);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    const edit = "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n";
    writeFileSync(copy, edit);
    // Another team's change to the same input, approved by the lead.
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds.\nFR2 refunds by store credit.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "store credit"], bob).status).toBe(0);
    fetchRecords(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, store credit" }, home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, store credit"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const step = next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(edit);
    expect(notices(step).join(" ")).toContain(
      "lead changed the requirements in the plan, and your copy has your own edits, so I kept yours as you left it and put the new version beside it, at ",
    );
  });

  // A live run: the lead approved a newer version of a shared input after the
  // team took its copy; approving the team's small change then wrote the
  // team's whole file over it, and the lead's newer text was gone.
  test("a change made on an older copy is put onto the lead's newer text, never over it", () => {
    const { home } = proposed();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements, with staff refunds (u4) approved by the lead\n\nFR1 refunds.\n");
    next(home.dir);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(homeCopy, "utf-8")).toBe("# Requirements, with staff refunds (u4) approved by the lead\n\nFR1 refunds, partial amounts too.\n");
  });

  test("a change that does not fit onto the lead's newer text changes nothing and says so, with both to read", () => {
    const { home } = proposed();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds, full amounts only.\n");
    next(home.dir);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).not.toBe(0);
    expect(readFileSync(homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full amounts only.\n");
    expect(String(amended.json?.error ?? amended.out)).toContain("was made on an older copy of the requirements");
    expect(String(amended.json?.error ?? amended.out)).toContain(".aidlc-engine/proposed/refunds/");
    // The way on is named: the lead's own text of the two put together is approved as written.
    expect(String(amended.json?.error ?? amended.out)).toContain(`amend refunds --input ${REQUIREMENTS} --answer approve --file <`);
  });

  // A live run: the lead said to put the team's change onto the current text
  // themselves, and with no way to approve that, the agent closed the proposal
  // as turned down: the record said the lead turned down what they approved.
  test("the lead's own text of the two put together is approved as written: the team hears it approved, and every team gets it", () => {
    const { home, alice, record } = proposed();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds, full amounts only.\n");
    next(home.dir);
    const merged = join(home.dir, "merged-requirements.md");
    writeFileSync(merged, "# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--file", merged,
      "--person-words", "apply it to the current requirements yourself"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const answer = planWordAt(home, "refunds") as { answers?: Array<{ answer?: string }>; amendments?: unknown[] };
    expect(answer.answers?.at(-1)?.answer).toBe("approved");
    expect(answer.amendments?.length).toBe(1);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
    // Her copy, still the text she proposed, takes the lead's answer.
    const taken = join(record, ...REQUIREMENTS.split("/"));
    expect(readFileSync(taken, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.\n");
  });

  // Two teams change the same input and the lead approves both: the second
  // change, made on the copy from before the first, was written over it whole,
  // and the first approved change was gone with no word.
  function firstChangeApproved() {
    const taken = refundsTakenInClone();
    const bob = cloneOf(taken.home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(taken.home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    const aliceCopy = join(taken.record, ...REQUIREMENTS.split("/"));
    writeFileSync(aliceCopy, "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    expect(next(taken.home.dir).ask_type).toBe("unit-amend");
    const first = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], taken.home.dir);
    expect(first.status, first.out).toBe(0);
    const homeCopy = join(taken.home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    return { ...taken, bob, bobRecord, bobCopy: join(bobRecord, ...REQUIREMENTS.split("/")), aliceCopy, homeCopy };
  }

  // bob sends his copy and the lead's step asks about it: that step.
  function secondChangeSent(bob: string, home: PlanHome): Record<string, unknown> {
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "name the checkout"], bob);
    expect(sent.status, sent.out).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const ask = next(home.dir);
    expect(ask.ask_type).toBe("unit-amend");
    return ask;
  }

  const approveSecond = (home: PlanHome, extra: string[] = []) =>
    run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", ...extra, "--person-words", "yes, name the checkout"], home.dir);

  const planText = (home: PlanHome): string => git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:inputs/${REQUIREMENTS}`]);

  const BOTH = "# Requirements for the checkout\n\nFR1 refunds, partial amounts too.\n";

  test("a second team's change made on the copy from before another team's approved change goes onto it, never over it", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(amended.json?.notice).toBe("The requirements are changed here and on the plan, for refunds and checkout-ui.");
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(t.home)).toBe(BOTH.trim());
    // Each team's copy takes both changes, with the lines it hears.
    fetchRecords(t.bob);
    const bobHears = notices(next(t.bob));
    expect(bobHears).toContain("The lead approved your change to the requirements.");
    expect(bobHears).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(readFileSync(t.bobCopy, "utf-8")).toBe(BOTH);
    fetchRecords(t.alice);
    expect(notices(next(t.alice))).toContain("lead changed the requirements in the plan; refunds uses the new version from here.");
    expect(readFileSync(t.aliceCopy, "utf-8")).toBe(BOTH);
  });

  // An agent reading the builder's whole file can take approving it for undoing
  // the change approved before it; the note beside the question says it does not.
  test("the lead's step for a change made on an earlier copy tells the agent approving keeps what was approved since; the question is as it was", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    const ask = secondChangeSent(t.bob, t.home);
    expect(String(ask.board_note)).toContain(
      "bob's version was made on an earlier copy of the requirements. Approving puts their change onto the requirements as it is " +
        "here now and keeps every change approved since.",
    );
    expect(String(ask.question)).toStartWith('bob proposes a change to the requirements for checkout-ui ("name the checkout"). Their version is at ');
    expect(String(ask.question)).toEndWith("Approve it for every Unit that uses it, or turn it down?");
    expect(String(ask.board_note)).toContain("when they answer a builder's proposed change, run");
  });

  test("the board's offer of a change made on an earlier copy, after the lead spoke without answering, tells the agent the same", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(t.bob, t.home);
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "let me think about the board first" }, t.home.dir);
    const step = next(t.home.dir);
    expect(step.ask_type).not.toBe("unit-amend");
    expect((step.offers as Array<{ question: string }>).map((offer) => offer.question).join(" ")).toContain("bob proposes a change to the requirements");
    expect(String(step.board_note)).toContain(
      "bob's version was made on an earlier copy of the requirements. Approving puts their change onto the requirements as it is " +
        "here now and keeps every change approved since.",
    );
  });

  test("the lead's step for a change made on the text as it is now says nothing of an earlier copy", () => {
    const t = firstChangeApproved();
    fetchRecords(t.bob);
    next(t.bob);
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds, partial amounts too.\n");
    const ask = secondChangeSent(t.bob, t.home);
    expect(String(ask.board_note)).not.toContain("was made on an earlier copy");
  });

  test("a second team that heard of another team's approved change and kept its own copy: its change goes onto the approved one", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    fetchRecords(t.bob);
    expect(notices(next(t.bob)).join(" ")).toContain("so I kept yours as you left it and put the new version beside it");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(t.home)).toBe(BOTH.trim());
    fetchRecords(t.bob);
    expect(notices(next(t.bob))).toContain("The lead approved your change to the requirements.");
    expect(readFileSync(t.bobCopy, "utf-8")).toBe(BOTH);
  });

  test("a team that took another team's approved change in and then changed that line: its change goes on as it wrote it", () => {
    const t = firstChangeApproved();
    fetchRecords(t.bob);
    expect(notices(next(t.bob))).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(readFileSync(t.bobCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const theirs = "# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n";
    writeFileSync(t.bobCopy, theirs);
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(theirs);
    expect(planText(t.home)).toBe(theirs.trim());
  });

  // Its build hears the approval only at its next look, so it still names the
  // copy from before its first change: that first change, sent back to it as
  // approved, is the copy its follow-up was made on.
  function ownFollowUpApproved(theirs: string) {
    const { home, alice, record } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const first = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(first.status, first.out).toBe(0);
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), theirs);
    // A proposal's time is kept to the second: the follow-up comes a second after the first.
    const firstAt = ((recordAt(home, "refunds")?.json?.proposals ?? []) as Array<{ at: string }>)[0]?.at;
    expect(firstAt).toBeString();
    Bun.sleepSync(Math.max(0, Date.parse(firstAt!) + 1000 - Date.now()));
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "the follow-up"], alice);
    expect(sent.status, sent.out).toBe(0);
    fetchRecords(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, the follow-up"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    expect(readFileSync(homeCopy, "utf-8")).toBe(theirs);
    expect(planText(home)).toBe(theirs.trim());
  }

  test("a team's follow-up on its own approved change, sent before its build heard the approval, goes on as it wrote it", () => {
    ownFollowUpApproved("# Requirements\n\nFR1 refunds, partial amounts too, in one currency only.\n");
  });

  test("a team's follow-up that takes back part of its own approved change, sent before its build heard the approval, goes on as it wrote it", () => {
    ownFollowUpApproved("# Requirements for the checkout\n\nFR1 refunds.\n");
  });

  test("a second team's change that does not fit onto another team's approved change changes nothing, and the lead's own text of the two is approved as written", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements\n\nFR1 refunds, full amounts only.\n");
    secondChangeSent(t.bob, t.home);
    const refused = approveSecond(t.home);
    expect(refused.status, refused.out).not.toBe(0);
    const said = String(refused.json?.error ?? refused.out);
    expect(said).toContain("bob's change was made on an older copy of the requirements, and it does not fit onto the requirements as it stands here now, so nothing was changed.");
    expect(said).toContain(".aidlc-engine/proposed/checkout-ui/");
    expect(said).toContain(`amend checkout-ui --input ${REQUIREMENTS} --answer approve --file <`);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(planText(t.home)).toBe("# Requirements\n\nFR1 refunds, partial amounts too.");
    const merged = join(t.home.dir, "merged-requirements.md");
    writeFileSync(merged, "# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const amended = approveSecond(t.home, ["--file", merged]);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    expect(planText(t.home)).toBe("# Requirements\n\nFR1 refunds, full or partial amounts.");
  });

  test("a change made on the copy from before the lead's own approved change, sent to that team, goes onto it", () => {
    const { home } = refundsTakenInClone();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobCopy = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/"));
    expect(notices(leadChangesRequirements(home, "partial amounts too"))).toContain(
      "The requirements you changed are on the plan now, for refunds and checkout-ui.",
    );
    writeFileSync(bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(bob, home);
    const amended = approveSecond(home);
    expect(amended.status, amended.out).toBe(0);
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    expect(readFileSync(homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(home)).toBe(BOTH.trim());
  });

  // bob's proposal sent, then his record made again by plain git with `change` applied to its proposal, as a record
  // anyone who can push to it may hold; the lead's step then asks about it.
  function secondChangeOnRecordAs(t: ReturnType<typeof firstChangeApproved>, change: (proposal: Record<string, unknown>) => void): void {
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "name the checkout"], t.bob);
    expect(sent.status, sent.out).toBe(0);
    const host = recordHostOf(t.home, "checkout-ui");
    const ref = `refs/aidlc/claims/${t.home.id8}/checkout-ui`;
    const scratch = tempDir("record-again");
    git(scratch, ["init", "-q"]);
    git(scratch, ["config", "user.name", "bob"]);
    git(scratch, ["config", "user.email", "bob@example.test"]);
    git(scratch, ["fetch", "-q", host, `${ref}:refs/tip`]);
    git(scratch, ["read-tree", "refs/tip"]);
    const json = JSON.parse(git(scratch, ["show", "refs/tip:unit.json"])) as { proposals: Array<Record<string, unknown>> };
    for (const proposal of json.proposals) change(proposal);
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: scratch, input: `${JSON.stringify(json, null, 2)}\n`, encoding: "utf-8" });
    git(scratch, ["update-index", "--cacheinfo", `100644,${blob.stdout.trim()},unit.json`]);
    git(scratch, ["push", "-q", host, `${git(scratch, ["commit-tree", git(scratch, ["write-tree"]), "-p", "refs/tip", "-m", "made again"])}:${ref}`]);
    expect(recordAt(t.home, "checkout-ui")?.json.proposals).toEqual(json.proposals);
    git(t.home.dir, ["fetch", "-q", "origin"]);
    expect(next(t.home.dir).ask_type).toBe("unit-amend");
  }

  // An AI-DLC before the copy went on a proposal writes none: its change is put
  // onto the approved text from the copy its take read.
  test("a change from a build that does not say which copy it was made on goes onto the approved text from the copy its take read", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeOnRecordAs(t, (proposal) => {
      delete proposal.taken;
    });
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
  });

  test("a change naming a copy the plan never held goes onto the approved text from the copy its take read", () => {
    for (const named of [`sha256:${"0".repeat(64)}`, "the copy from before"]) {
      const t = firstChangeApproved();
      writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
      secondChangeOnRecordAs(t, (proposal) => {
        proposal.taken = named;
      });
      const amended = approveSecond(t.home);
      expect(amended.status, amended.out).toBe(0);
      expect(readFileSync(t.homeCopy, "utf-8"), named).toBe(BOTH);
    }
  });

  // Windows: a copy whose line endings a checkout turned to CRLF is the same text.
  test("the lead's own copy written with CRLF keeps its line endings when a second team's change goes onto it", () => {
    const t = firstChangeApproved();
    writeFileSync(t.homeCopy, readFileSync(t.homeCopy, "utf-8").replace(/\n/g, "\r\n"));
    writeFileSync(t.bobCopy, "# Requirements for the checkout\n\nFR1 refunds.\n");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH.replace(/\n/g, "\r\n"));
    expect(planText(t.home)).toBe(BOTH.trim());
  });

  test("a second team's copy written with CRLF goes onto the approved text as one with LF does", () => {
    const t = firstChangeApproved();
    writeFileSync(t.bobCopy, "# Requirements for the checkout\r\n\r\nFR1 refunds.\r\n");
    secondChangeSent(t.bob, t.home);
    const amended = approveSecond(t.home);
    expect(amended.status, amended.out).toBe(0);
    expect(readFileSync(t.homeCopy, "utf-8")).toBe(BOTH);
    expect(planText(t.home)).toBe(BOTH.trim());
  });

  test("the owner is asked once at the home, and their approval reaches every team building with it", () => {
    const { home, alice } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const ask = next(home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-amend");
    const proposedAt = `aidlc/spaces/default/intents/${HOME_RECORD}/.aidlc-engine/proposed/refunds/${REQUIREMENTS}`;
    expect(ask.question).toBe(
      `alice proposes a change to the requirements for refunds ("refunds need partial amounts"). Their version is at ${proposedAt}. ` +
        "Approve it for every Unit that uses it, or turn it down?",
    );
    expect(readFileSync(join(home.dir, ...proposedAt.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(String(ask.amend_command)).toContain(`amend refunds --input ${REQUIREMENTS} --answer <approve|reject>`);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(amended.json?.notice).toBe(
      "The requirements are changed here and on the plan, for refunds and checkout-ui.",
    );
    expect(readFileSync(join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")), "utf-8"))
      .toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    // bob's build takes the new copy and hears it once; nothing is asked of him.
    fetchRecords(bob);
    const step = next(bob);
    expect(notices(step)).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(step.kind).toBe("run-stage");
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(notices(next(bob))).not.toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    // The team that proposed it hears the answer.
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
  });

  test("an approved change names who put it on the plan, by the name git gives that change, with later changes on top", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    git(home.dir, ["config", "--local", "user.name", "morgan"]);
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    planCommitsOnTop(home, "sam", 1);
    fetchRecords(bob);
    const said = notices(next(bob));
    expect(said).toContain("morgan changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(said.join(" ")).not.toContain("sam changed");
  });

  test("a change made more than 50 plan changes ago names nobody", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    planCommitsOnTop(home, "sam", 50);
    fetchRecords(bob);
    const said = notices(next(bob));
    expect(said).toContain("The requirements changed in the plan; checkout-ui uses the new version from here.");
    expect(said.join(" ")).not.toContain("sam changed");
  });

  // The header's 'on every Guard Policy': under strict, the stages that used
  // the changed input read as current in the team's build, so it is asked
  // nothing again.
  test("under a strict Guard Policy the approved change reaches a team's build as a fact, and no finished stage is asked about again", () => {
    const { home } = proposed();
    const state = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^(## Runtime State)$/m, "$1\n- **Guard Policy**: strict (set by you)"));
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "strict"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    // The lead shares the plan again, with its Guard Policy.
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    expect(readFileSync(join(record, "aidlc-state.md"), "utf-8")).toMatch(/^- \*\*Guard Policy\*\*: strict/m);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    fetchRecords(bob);
    const step = next(bob);
    expect(notices(step)).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
    expect(step.kind, JSON.stringify(step).slice(0, 600)).toBe("run-stage");
    expect(JSON.stringify(step)).not.toContain("changed after");
    expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
  });

  // Arden's call on a live run: a team's own edit of its copy was written over
  // by the lead's change. Their edit stays as they left it, the new version
  // goes beside it, said once, and the lead hears it was made on the older one.
  test("a team that edited its copy keeps its edit, gets the lead's new version beside it once, and the lead hears it", () => {
    const { home, alice, record } = refundsTakenInClone();
    // web proposes a change; payments edited its own copy meanwhile.
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const sent = run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "refunds need partial amounts"], bob);
    expect(sent.status, sent.out).toBe(0);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds. FR9 the payments team's own note.\n");
    fetchRecords(home.dir);
    const amended = run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    fetchRecords(alice);
    const beside = `${REQUIREMENTS.replace(/\.md$/, "")}.from-lead.md`;
    const line = "lead changed the requirements in the plan, and your copy has your own edits, so I kept yours as you left it " +
      `and put the new version beside it, at aidlc/spaces/payments/intents/${basename(record)}/${beside}: compare the two and keep what you want.`;
    expect(notices(next(alice))).toContain(line);
    expect(readFileSync(copy, "utf-8")).toBe("# Requirements\n\nFR1 refunds. FR9 the payments team's own note.\n");
    expect(readFileSync(join(record, ...beside.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    expect(notices(next(alice))).not.toContain(line);
    // Their result tells the lead, once, that their copy was edited on the version before.
    codeGenerated(alice, record);
    const pushed = run(UNIT, ["push"], alice);
    expect(pushed.status, pushed.out).toBe(0);
    fetchRecords(home.dir);
    const heard = "alice's copy of the requirements has their own edit, made on the version before your change, and they kept it: " +
      "what they built uses theirs.";
    const lead = personsChat("lead-chat");
    expect(notices(next(home.dir, lead))).toContain(heard);
    expect(notices(next(home.dir, lead))).not.toContain(heard);
  });

  // A live run: the lead approved a change while web's chat was in Code
  // Generation; web heard nothing until its push 22 minutes later, then that
  // the change came "after checkout-ui was pushed", and no redo was offered.
  test("a change approved while a team's chat is open is heard at its next stage, and one before its push is never called after it", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const chat = personsChat("bob-chat");
    // bob's chat has looked at its claim once already.
    personsNext(bob, chat, "bob-chat");
    // The lead's step puts the change to them, seeing bob's take, and they approve it.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    // Its build moves on to its next stage in the same chat: the change is heard there, with no fetch by hand.
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    const statePath = join(record, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: code-generation"));
    const step = personsNext(bob, chat, "bob-chat");
    expect(notices(step).join(" "), JSON.stringify(step).slice(0, 500)).toContain("lead changed the requirements");
    expect(notices(step).join(" ")).not.toContain("checkout-ui stays as you pushed it");
  });

  // A live run (decision 34): the lead changed the requirements and approved
  // the redone Requirements Analysis; no team's claim got the change, the
  // team heard nothing, and the agent made up its own question about it.
  test("the lead's own approved change to an input teams build with reaches each of them once; an edit not approved does not", () => {
    const { home, alice } = refundsTakenInClone();
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds. FR2 no alerts on refunds.\n");
    // Not approved yet: nothing goes to the teams.
    next(home.dir);
    expect((planWordAt(home, "refunds") as { amendments?: unknown[] }).amendments ?? []).toEqual([]);
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const lead = personsChat("lead-chat");
    const step = personsNext(home.dir, lead, "lead-chat");
    // A Unit not done: the line as it was, nothing added.
    expect(notices(step), JSON.stringify(step).slice(0, 400)).toContain(
      "The requirements you changed are on the plan now, for refunds.",
    );
    expect((planWordAt(home, "refunds") as { amendments?: unknown[] }).amendments?.length).toBe(1);
    fetchRecords(alice);
    expect(notices(next(alice)).join(" ")).toContain("lead changed the requirements");
    // Said once at the lead's project.
    expect(notices(personsNext(home.dir, lead, "lead-chat")).join(" ")).not.toContain("you changed reach");
  });

  // A live run: the team's Unit was built, pushed and merged; the lead
  // redid Requirements Analysis with a wording change "so the web team gets
  // it too", and the team's next chat heard nothing.
  test("the lead's own approved change reaches a Unit already done and merged, with the offer of follow-up work", () => {
    // The team's Unit is the only one taken: once it is done, nobody builds a
    // Unit, and the change still reaches it.
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, said the new way.\n");
    writeFileSync(join(homeRecord, "inception", "units-generation", "unit-of-work.md"), "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    appendAuditEntry("GATE_APPROVED", { Stage: "units-generation", "User Input": "Approve" }, home.dir);
    const lead = personsChat("lead-chat");
    // The lead hears it is not rebuilt, and with whom it goes back, once for both changes.
    const step = personsNext(home.dir, lead, "lead-chat");
    const told = notices(step);
    expect(told).toContain("The unit of work you changed is on the plan now, for refunds.");
    expectDoneLine(step, "The requirements you changed are on the plan now, for refunds. refunds is already done, so it is not rebuilt, " +
      "and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back to alice, or built here.", "refunds");
    expect(told.filter((line) => line.includes("already done"))).toHaveLength(1);
    fetchRecords(alice);
    // One offer for both, never one per file.
    const heard = notices(next(alice));
    expect(heard).toContain(
      "lead changed the requirements and the unit of work in the plan, and refunds is already done. Do you want me to start follow-up work for them?",
    );
    expect(heard.filter((line) => line.includes("follow-up work"))).toHaveLength(1);
  });

  test("two changes by two people after the Unit is done are one offer naming each", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    const lead = personsChat("lead-chat");
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    personsNext(home.dir, lead, "lead-chat");
    git(home.dir, ["config", "--local", "user.name", "sam"]);
    writeFileSync(join(homeRecord, "inception", "units-generation", "unit-of-work.md"), "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "units-generation", "User Input": "Approve" }, home.dir);
    personsNext(home.dir, lead, "lead-chat");
    fetchRecords(alice);
    const heard = notices(next(alice));
    expect(heard).toContain("lead changed the requirements in the plan, sam changed the unit of work in the plan, and refunds is " +
      "already done. Do you want me to start follow-up work for these changes?");
    expect(heard.filter((line) => line.includes("follow-up work"))).toHaveLength(1);
  });

  // A live run: every Unit was done, the lead's own too, so the step after
  // the lead's approved redo was Build and Test, which never sent the change.
  test("the lead's approved change reaches a done team Unit from the lead's step past the Units too", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    // The lead's project is past its Unit stages, at Build and Test.
    const statePath = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace(/^- \[[ -]\] (functional-design|nfr-requirements|nfr-design|infrastructure-design|code-generation) /gm, "- [x] $1 ")
      .replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: build-and-test"));
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, in the lead's new words.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const lead = personsChat("lead-chat");
    const step = personsNext(home.dir, lead, "lead-chat");
    expectDoneLine(step, "The requirements you changed are on the plan now, for refunds. " +
      "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. " +
      "Say if you want refunds sent back to alice, or built here.", "refunds");
    expect((planWordAt(home, "refunds") as { amendments?: unknown[] }).amendments?.length).toBe(1);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
  });

  // The agent's way for the lead's answer to that line: the one Unit it names outright, else the one they mean.
  const routeFor = (unit: string | null): string => "When the person asks to send a Unit already done back to its builder, or to build it " +
    `again here, run \`${withCopyLaunchOptions(`bun .claude/tools/aidlc-orchestrate.ts next --stage code-generation --unit ${unit ?? "<unit>"}`)}\`` +
    `${unit === null ? ", with the name of the Unit they mean," : ""} and follow what it returns.`;

  const ROUTE_START = "send a Unit already done back to its builder";

  // Every form the lead can meet ends "or built here.", and the step that says it hands the agent the way once,
  // in its standing note, never beside the line.
  function expectDoneLine(step: Record<string, unknown>, line: string, unit: string | null): void {
    expect(notices(step), JSON.stringify(step).slice(0, 400)).toContain(line);
    expect(line.endsWith("or built here.")).toBe(true);
    expect(String(step.board_note), JSON.stringify(step).slice(0, 400)).toContain(routeFor(unit));
    expect(String(step.change_notices_note ?? "")).not.toContain(ROUTE_START);
    expect(JSON.stringify(step).split(ROUTE_START)).toHaveLength(2);
  }

  test("the lead's steps hand the agent the way for a done Unit a change reached, from the step that says it, in an ask and in parts, until it is sent back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    const statePath = join(homeRecord, "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace(/^- \[[ -]\] (functional-design|nfr-requirements|nfr-design|infrastructure-design|code-generation) /gm, "- [x] $1 ")
      .replace(/^- \*\*Current Stage\*\*: .*$/m, "- **Current Stage**: build-and-test"));
    const lead = personsChat("lead-chat");
    // An ask: the bring-them-up-to-date question at Build and Test carries the line.
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    const asked = personsNext(home.dir, lead, "lead-chat");
    expect(asked.ask_type, JSON.stringify(asked).slice(0, 400)).toBe("team-handover");
    expectDoneLine(asked, "The requirements you changed are on the plan now, for refunds. refunds is already done, so it is not rebuilt, " +
      "and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back to alice, or built here.", "refunds");
    // A step in parts: with a few rules of the team's own, Build and Test's rules come first, and the run-stage
    // that ends them carries a second change's line.
    expect(run(UNIT, ["catch-up"], home.dir).status).toBe(0);
    addTeamRules(home.dir);
    writeFileSync(join(homeRecord, "inception", "units-generation", "unit-of-work.md"), "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n");
    appendAuditEntry("GATE_APPROVED", { Stage: "units-generation", "User Input": "Approve" }, home.dir);
    expect(hook(home.dir, lead, { hook_event_name: "UserPromptSubmit", session_id: "lead-chat", prompt: "/aidlc" }).status).toBe(0);
    let part = run(ORCH, ["next"], home.dir, lead).json ?? {};
    expect(part.kind, JSON.stringify(part).slice(0, 400)).toBe("load-steering");
    for (let parts = 0; part.kind === "load-steering" && parts < 50; parts++) {
      part = run(ORCH, ["continue", String(part.receipt)], home.dir, lead).json ?? {};
    }
    expect(part.kind, JSON.stringify(part).slice(0, 400)).toBe("run-stage");
    expectDoneLine(part, "The unit of work you changed is on the plan now, for refunds. refunds is already done, so it is not rebuilt. " +
      "Say if you want refunds sent back to alice, or built here.", "refunds");
    // A later step says no such line, and its standing note still hands the way while refunds stays done.
    const after = personsNext(home.dir, lead, "lead-chat");
    expect(notices(after).some((line) => line.endsWith("or built here."))).toBe(false);
    expect(String(after.board_note), JSON.stringify(after).slice(0, 400)).toContain(routeFor("refunds"));
    // Sent back: it is no longer done, and the standing note hands no such way.
    const back = run(UNIT, ["send-back", "refunds", "--person-words", "refunds needs the new requirements"], home.dir);
    expect(back.status, back.out).toBe(0);
    const sentBack = String(next(home.dir).board_note);
    expect(sentBack).toContain("release <unit>");
    expect(sentBack).not.toContain(ROUTE_START);
  });

  test("built here, a done Unit the lead changed is no longer handed to the agent as one to send back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    leadChangesRequirements(home, "said the new way");
    expect(String(next(home.dir).board_note)).toContain(routeFor("refunds"));
    const here = run(UNIT, ["assign", "--here", "refunds", "--person-words", "we build refunds again here"], home.dir);
    expect(here.status, here.out).toBe(0);
    const builtHere = String(next(home.dir).board_note);
    expect(builtHere).toContain("release <unit>");
    expect(builtHere).not.toContain(ROUTE_START);
  });

  // The lead's requirements changed and approved, at the lead's next step in their chat.
  function leadChangesRequirements(home: PlanHome, words: string): Record<string, unknown> {
    const homeRecord = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    writeFileSync(join(homeRecord, ...REQUIREMENTS.split("/")), `# Requirements\n\nFR1 refunds, ${words}.\n`);
    appendAuditEntry("GATE_APPROVED", { Stage: "requirements-analysis", "User Input": "Approve" }, home.dir);
    return personsNext(home.dir, personsChat("lead-chat"), "lead-chat");
  }

  test("a done Unit whose builder git had no name for: the lead hears it goes back to its builder", () => {
    // Git with no user.name on alice's computer: her commits still carry a name, the take and the push have none to record.
    const nameless: NodeJS.ProcessEnv = { ...ENV, GIT_AUTHOR_NAME: "nameless", GIT_COMMITTER_NAME: "nameless" };
    const { home, hosts, alice, record } = refundsTakenInClone((clone) => git(clone, ["config", "user.name", ""]), undefined, nameless);
    codeGenerated(alice, record);
    const pushed = run(UNIT, ["push"], alice, nameless);
    expect(pushed.status, pushed.out).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expectDoneLine(leadChangesRequirements(home, "said the new way"), "The requirements you changed are on the plan now, for refunds. " +
      "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: its builder hears it from you. " +
      "Say if you want refunds sent back to its builder, or built here.", "refunds");
  });

  test("two done Units built by two teams: the lead hears both are not rebuilt, and picks which goes back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone(undefined, TWO_BUILDS_PLAN);
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    const bob = cloneOf(home.remote, "bob");
    cloneCode(hosts["checkout-api"], bob, "checkout-api", "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const ui = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    mkdirSync(join(bob, "checkout-api", "src"), { recursive: true });
    writeFileSync(join(bob, "checkout-api", "src", "ui.ts"), "export const ui = 1;\n");
    mkdirSync(join(ui, "construction", "checkout-ui", "code-generation"), { recursive: true });
    writeFileSync(join(ui, "construction", "checkout-ui", "code-generation", "source-manifest.json"), `${JSON.stringify({
      stage: "code-generation", unit: "checkout-ui", version: 1, writes: [{ repo: "checkout-api", path: "src/ui.ts" }],
    }, null, 2)}\n`);
    const pushed = run(UNIT, ["push"], bob);
    expect(pushed.status, pushed.out).toBe(0);
    mergeOnHost(hosts["checkout-api"], "checkout-ui", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expect(planWordAt(home, "checkout-ui")).toMatchObject({ done: true });
    expectDoneLine(leadChangesRequirements(home, "for both teams"), "The requirements you changed are on the plan now, for refunds and checkout-ui. " +
      "refunds and checkout-ui are already done, so they are not rebuilt, and AI-DLC sends no notice of the change: their builders hear it from you. " +
      "Say which you want sent back, or built here.", null);
  });

  test("a done Unit, in a chat that already heard AI-DLC sends no notice: the rest of the line stands", () => {
    const { home, hosts, alice, record } = proposed();
    // The lead turns alice's change down in their chat, which says once that AI-DLC sends no notice.
    const lead = personsChat("lead-chat");
    expect(personsNext(home.dir, lead, "lead-chat").ask_type).toBe("unit-amend");
    expect(hook(home.dir, lead, { hook_event_name: "UserPromptSubmit", session_id: "lead-chat", prompt: "turn it down" }).status).toBe(0);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "turn it down"], home.dir, lead);
    expect(down.status, down.out).toBe(0);
    expect(String(down.json?.notice)).toContain("AI-DLC sends no notice of it.");
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    expectDoneLine(leadChangesRequirements(home, "said the new way"), "The requirements you changed are on the plan now, for refunds. " +
      "refunds is already done, so it is not rebuilt. Say if you want refunds sent back to alice, or built here.", "refunds");
  });

  test("a done Unit and one under way on one line: only the done one is said not rebuilt", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    fetchRecords(home.dir);
    expectDoneLine(leadChangesRequirements(home, "for both teams"), "The requirements you changed are on the plan now, for refunds and checkout-ui. " +
      "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. " +
      "Say if you want refunds sent back to alice, or built here.", "refunds");
  });

  test("a team that left its copy as it was takes the lead's new version, as before", () => {
    const { home } = proposed();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    // The lead's step puts the change to them, seeing bob's take, and they approve it.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(bob);
    expect(notices(next(bob))).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
  });

  // A take the lead's chat had not seen when it approved, or one made after the
  // approval from the plan as last pushed: the lead's next step sends the
  // approved change onto that claim too. The approval is read from the
  // renewed receipt of the lead's Requirements Analysis, which a run has.
  function receiptHere(dir: string) {
    const basis = JSON.stringify({ schema: 3, graphContract: "g", projectType: null, inputs: [], outputs: [{ artifact: "requirements", producer: "requirements-analysis", required: true, instanceCount: 1, presentCount: 1, structureHash: "a", contentHash: "a" }] });
    appendAuditEntry("STAGE_COMPLETED", { Stage: "requirements-analysis", "Validation Basis": basis }, dir);
  }

  test("a Unit taken while the lead's answer is open hears the approved change at the lead's next step", () => {
    const { home } = proposed();
    receiptHere(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    next(home.dir);
    fetchRecords(bob);
    expect(notices(next(bob))).toContain("lead changed the requirements in the plan; checkout-ui uses the new version from here.");
  });

  // The approval is on the plan at once, so a take after it reads the approved text there.
  test("a Unit taken after the approval takes the approved change from the plan, with nothing to hear about it", () => {
    const { home } = proposed();
    receiptHere(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes" }, home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    expect(readFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    next(home.dir);
    fetchRecords(bob);
    expect(notices(next(bob)).join(" ")).not.toContain("lead changed the requirements");
  });

  // A live run: a team's own proposed copy was written back to an older
  // change of the lead's at its next step, while it was told it carries on
  // with its version until the lead decides, and again after the lead
  // approved it.
  test("a team's proposed copy stays its own while the proposal waits; once approved, that is the copy it builds on", () => {
    const { home, alice, record } = refundsTakenInClone();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const bobIntents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(bobIntents, readdirSync(bobIntents).find((name) => name.endsWith("-checkout-ui"))!);
    // The lead approves web's change first; it reaches payments too.
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds.\n\nFR2 the checkout shows refunds.\n");
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "show refunds"], bob).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(alice);
    next(alice);
    const copy = join(record, ...REQUIREMENTS.split("/"));
    expect(readFileSync(copy, "utf-8")).toBe("# Requirements\n\nFR1 refunds.\n\nFR2 the checkout shows refunds.\n");
    // payments then proposes its own change on that copy: it keeps its version while the lead decides.
    const theirs = "# Requirements\n\nFR1 refunds, partial amounts too.\n\nFR2 the checkout shows refunds.\n";
    writeFileSync(copy, theirs);
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "partial refunds"], alice).status).toBe(0);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(theirs);
    // The lead approves it: that is the copy everyone builds on, never rewritten back.
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(alice);
    next(alice);
    next(alice);
    expect(readFileSync(copy, "utf-8")).toBe(theirs);
    fetchRecords(bob);
    next(bob);
    expect(readFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "utf-8")).toBe(theirs);
  });

  test("a team that changed its copy is asked once whether to send it home, and the send is not asked again", () => {
    const { alice, record, home } = refundsTakenInClone();
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, in two steps.\n");
    const ask = next(alice);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-propose");
    expect(ask.question).toBe(
      "You changed the requirements here. Do you want me to put your change on refunds's record in checkout-api, for the lead " +
        "to decide? I'd put it there: if the lead approves it, the plan has it for every Unit that uses it.",
    );
    const choices = ask.choices as Array<{ label: string; command?: string }>;
    expect(choices.map((choice) => choice.label)).toEqual(["Put it on the record", "Keep it here only"]);
    expect(String(choices[0].command)).toEndWith(`aidlc-unit.ts propose --input ${REQUIREMENTS} --request-file aidlc/.aidlc-engine/request-text/unit-propose.txt`);
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "send it"], alice).status).toBe(0);
    expect(next(alice).ask_type).not.toBe("unit-propose");
    expect(recordAt(home, "refunds")?.json?.proposals).toEqual([expect.objectContaining({ input: REQUIREMENTS })]);
  });

  test("a pushed build hears an approved change as a fact, with nothing reopened or asked", () => {
    const { home, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    // web proposes a change to the input refunds was built with too; the home approves it.
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const intents = join(bob, "aidlc", "spaces", "web", "intents");
    const bobRecord = join(intents, readdirSync(intents).find((name) => name.endsWith("-checkout-ui"))!);
    writeFileSync(join(bobRecord, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, shown in the UI.\n");
    expect(run(UNIT, ["propose", "--input", REQUIREMENTS, "--person-words", "the UI shows refunds"], bob).status).toBe(0);
    fetchRecords(home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    fetchRecords(alice);
    const step = next(alice);
    expect(notices(step)).toContain("lead changed the requirements in the plan; refunds stays as you pushed it.");
    expect(JSON.stringify(step)).not.toContain("Do you want me to redo");
  });

  test("turned down: the team hears the owner's words and carries on with the approved one", () => {
    const { home, alice } = proposed();
    next(home.dir);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", "partial refunds wait for phase two"], home.dir);
    expect(down.status, down.out).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      'The lead turned down your change to the requirements: "partial refunds wait for phase two". I\'m carrying on with the approved one.',
    );
  });

  // The fork leg (P2): the lead's words ended in a full stop, and the line put
  // another after the quote.
  for (const words of ["Partial refunds wait for phase two.", "Not this time!", "Can it wait?"]) {
    test(`turned down in words that end in ${words.at(-1)}: no second stop after them`, () => {
      const { home, alice } = proposed();
      next(home.dir);
      const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", words], home.dir);
      expect(down.status, down.out).toBe(0);
      fetchRecords(alice);
      expect(notices(next(alice))).toContain(
        `The lead turned down your change to the requirements: "${words}" I'm carrying on with the approved one.`,
      );
    });
  }

  // Someone else's words in a line the agent speaks from: their double quotes
  // and backticks read as single quotes, so they cannot end the quote and what
  // they marked stays marked, and their line breaks read on one line.
  test("a team's words with quotes, backticks and a line break: the owner's question quotes them on one line", () => {
    const taken = refundsTakenInClone();
    writeFileSync(join(taken.record, ...REQUIREMENTS.split("/")), "# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const words = 'refunds need "partial" amounts\nin `cents`';
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", words], taken.alice).status).toBe(0);
    git(taken.home.dir, ["fetch", "-q", "origin"]);
    const ask = next(taken.home.dir);
    expect(ask.ask_type, JSON.stringify(ask)).toBe("unit-amend");
    expect(String(ask.question)).toStartWith("alice proposes a change to the requirements for refunds (\"refunds need 'partial' amounts in 'cents'\").");
  });

  test("turned down in words with quotes, backticks and a line break: the team hears them on one line", () => {
    const { home, alice } = proposed();
    next(home.dir);
    const down = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "reject", "--person-words", 'not "now"\nafter `v2`'], home.dir);
    expect(down.status, down.out).toBe(0);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "The lead turned down your change to the requirements: \"not 'now' after 'v2'\". I'm carrying on with the approved one.",
    );
  });

  test("the answer is the person's: only with a turn of theirs behind it", () => {
    const { home } = proposed();
    const guarded: NodeJS.ProcessEnv = { ...ENV, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "" };
    next(home.dir);
    const early = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir, guarded);
    expect(early.status).not.toBe(0);
    expect(String(early.json?.error)).toStartWith("The answer to a proposed change is the person's own word: ask them first, then run this with their words.");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "yes, partial refunds" }, home.dir);
    const theirs = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir, guarded);
    expect(theirs.status, theirs.out).toBe(0);
  });

  test("asked once: after the person spoke without answering, the board says it waits on its row and offers it, once each", () => {
    const { home } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    appendAuditEntry("HUMAN_TURN", { "Person Reply": "let me think about the board first" }, home.dir);
    const step = next(home.dir);
    expect(step.ask_type).not.toBe("unit-amend");
    expect(String(step.narration)).toContain("taken by alice; the change alice proposed to the requirements waits for your answer");
    const proposedAt = `aidlc/spaces/default/intents/${HOME_RECORD}/.aidlc-engine/proposed/refunds/${REQUIREMENTS}`;
    expect((step.offers as Array<{ question: string }>).map((offer) => offer.question)).toContain(
      `alice proposes a change to the requirements for refunds ("refunds need partial amounts"). Their version is at ${proposedAt}. ` +
        "Approve it for every Unit that uses it, or turn it down?",
    );
    expect(JSON.stringify(step)).not.toContain("approve it or turn it down when you are ready");
  });

  test("a file name only one waiting change ends with names it; its answer is recorded under that change's own path", () => {
    const { home, alice } = proposed();
    receiptHere(home.dir);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const amended = run(UNIT, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(amended.status, amended.out).toBe(0);
    expect(amended.json?.notice).toBe("The requirements are changed here and on the plan, for refunds.");
    expect(readFileSync(join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")), "utf-8"))
      .toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    const word = planWordAt(home, "refunds") as { answers?: Array<{ input: string }>; amendments?: Array<{ input: string }> };
    expect(word.answers?.map((entry) => entry.input)).toEqual([REQUIREMENTS]);
    expect(word.amendments?.map((entry) => entry.input)).toEqual([REQUIREMENTS]);
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "SHARED_INPUT_AMENDED")
      .map((row) => auditBlockField(row.block, "Input"))).toEqual([REQUIREMENTS]);
    fetchRecords(alice);
    expect(notices(next(alice))).toContain("The lead approved your change to the requirements.");
  });

  test("a name that matches no waiting change, or only part of a file name, is refused with the change that does wait, and nothing is recorded", () => {
    const { home } = proposed();
    expect(next(home.dir).ask_type).toBe("unit-amend");
    for (const given of ["ments.md", "contract-summary.md"]) {
      const refused = run(UNIT, ["amend", "refunds", "--input", given, "--answer", "approve", "--person-words", "yes"], home.dir);
      expect(refused.status).not.toBe(0);
      expect(String(refused.json?.error ?? refused.out)).toBe(`refunds has no change to ${given} waiting for an answer. ` +
        `The change alice proposed to the requirements (${REQUIREMENTS}) waits for your answer.`);
    }
    expect((planWordAt(home, "refunds") as { answers?: unknown[] } | undefined)?.answers ?? []).toEqual([]);
  });

  test("two waiting changes are both named, in the record's order, and nothing is recorded", () => {
    const { home, alice, record } = proposed();
    const UNITS = "inception/units-generation/unit-of-work.md";
    writeFileSync(join(record, ...UNITS.split("/")), "# Units of work\n\nrefunds (partial too), checkout-ui, reporting.\n");
    expect(run(UNIT, ["propose", "--input", "unit-of-work.md", "--person-words", "partial refunds unit"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    const refused = run(UNIT, ["amend", "refunds", "--input", "contract-summary.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error ?? refused.out)).toBe("refunds has no change to contract-summary.md waiting for an answer. " +
      `The changes alice proposed to the requirements (${REQUIREMENTS}) and the unit of work (${UNITS}) wait for your answer.`);
    expect((planWordAt(home, "refunds") as { answers?: unknown[] } | undefined)?.answers ?? []).toEqual([]);
  });

  test("one reader of a file name for propose and amend: the path itself, else every path ending with it on a folder boundary", async () => {
    const { inputsNamed } = await import("../../dist/claude/.claude/tools/aidlc-unit-teams.ts");
    const UNITS = "inception/units-generation/unit-of-work.md";
    // Two paths ending with the name: amend names neither.
    expect(inputsNamed(["inception/a/notes.md", "inception/b/notes.md"], "notes.md")).toEqual(["inception/a/notes.md", "inception/b/notes.md"]);
    expect(inputsNamed([REQUIREMENTS, UNITS], REQUIREMENTS)).toEqual([REQUIREMENTS]);
    expect(inputsNamed([REQUIREMENTS, UNITS], "requirements.md")).toEqual([REQUIREMENTS]);
    expect(inputsNamed([REQUIREMENTS, UNITS], "requirements")).toEqual([REQUIREMENTS]);
    expect(inputsNamed([REQUIREMENTS, UNITS], "ments.md")).toEqual([]);
  });

  // With nothing of that Unit's waiting, the refusal names the way on for a change nobody proposed: the lead's own
  // form, for the one shared input the name matches. Where another change of that Unit waits, it names that instead.
  const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const leadsOwnWay = (unit: string, given: string, name: string, input: string) => new RegExp(
    `^${esc(`${unit} has no change to ${given} waiting for an answer. When the lead wants to change the ${name} themselves, run \``)}` +
      `[^\`]* amend --input ${esc(input)} ${esc("[--file <file with the new text>]")} [^\`]*` +
      `${esc("` on their word (show them the text first when you wrote it): it goes on the plan and to the teams building with it.")}$`,
  );

  test("a Unit given back keeps its change waiting, and a name for it is refused naming no change, only the lead's own way", () => {
    const { home } = proposed();
    expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
    const refused = run(UNIT, ["amend", "refunds", "--input", "contract-summary.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(String(refused.json?.error ?? refused.out)).toMatch(
      leadsOwnWay("refunds", "contract-summary.md", "contract summary", "inception/contract-design/contract-summary.md"),
    );
  });

  test("with no change waiting, or the Unit not there, the refusal names no change and names the lead's own way on", () => {
    const { home } = refundsTakenInClone();
    const none = run(UNIT, ["amend", "refunds", "--input", "requirements.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(String(none.json?.error ?? none.out)).toMatch(leadsOwnWay("refunds", "requirements.md", "requirements", REQUIREMENTS));
    const unknown = run(UNIT, ["amend", "nosuch", "--input", "requirements.md", "--answer", "approve", "--person-words", "yes"], home.dir);
    expect(String(unknown.json?.error ?? unknown.out)).toMatch(leadsOwnWay("nosuch", "requirements.md", "requirements", REQUIREMENTS));
  });

  test("a Unit already done hears it with an offer of follow-up work, and is never reopened", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("payments", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const copy = join(readdirSync(join(bob, "aidlc", "spaces", "payments", "intents")).map((name) => join(bob, "aidlc", "spaces", "payments", "intents", name)).find((dir) => dir.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, with receipts.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md"], bob).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    expect(run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, receipts"], home.dir).status).toBe(0);
    const before = readFileSync(join(record, "aidlc-state.md"), "utf-8");
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
    const after = readFileSync(join(record, "aidlc-state.md"), "utf-8");
    expect(after.match(/^- \[.\] [a-z-]+ /gm)).toEqual(before.match(/^- \[.\] [a-z-]+ /gm));
  });

  // The lead's line for the same act: a team's change they approve reaches a Unit already done and merged. It is
  // not rebuilt, and whether it goes back to its builder or is built here is the lead's to say, as after a redo.
  test("a team's change the lead approves that reaches a Unit already done and merged says it is not rebuilt, and to whom it goes back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("payments", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const copy = join(readdirSync(join(bob, "aidlc", "spaces", "payments", "intents")).map((name) => join(bob, "aidlc", "spaces", "payments", "intents", name)).find((dir) => dir.endsWith("-checkout-ui"))!, ...REQUIREMENTS.split("/"));
    writeFileSync(copy, "# Requirements\n\nFR1 refunds, with receipts.\n");
    expect(run(UNIT, ["propose", "--input", "requirements.md"], bob).status).toBe(0);
    fetchRecords(home.dir);
    next(home.dir);
    const approved = run(UNIT, ["amend", "checkout-ui", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, receipts"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.json?.notice).toBe("The requirements are changed here and on the plan, for refunds and checkout-ui. refunds is already " +
      "done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back " +
      "to alice, or built here.");
    // The way for the lead's answer comes with the lead's next step.
    expect(String(next(home.dir).board_note)).toContain(routeFor("refunds"));
  });

  // The proposing team's own change, approved as it sent it after its Unit was done: the text is its own, so the line
  // names nothing as left on the old text.
  test("a team's own change the lead approves as sent after its Unit is done and merged names nothing as not rebuilt", () => {
    const { home, hosts, alice, record } = proposed();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial amounts"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.json?.notice).toBe("The requirements are changed here and on the plan, for refunds.");
  });

  // The proposing team's change approved with the lead's own text of it, after its Unit was done: the text is not the
  // one it sent, so it is named as not rebuilt.
  test("a team's own change the lead approves with their own text after its Unit is done and merged names it as not rebuilt", () => {
    const { home, hosts, alice, record } = proposed();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const own = join(home.dir, "lead-requirements.md");
    writeFileSync(own, "# Requirements\n\nFR1 refunds, full or partial amounts.\n");
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--file", own,
      "--person-words", "approve it with my wording"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.json?.notice).toBe("The requirements are changed here and on the plan, for refunds. refunds is already done, so it is " +
      "not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. Say if you want refunds sent back to alice, or built here.");
  });

  // A team's live run: on the first day of parallel building the lead put two teams' changes to a shared input
  // together by hand, and with no way to send it, carried the file to a builder to propose it back to them.
  const homeCopyOf = (home: { dir: string }) => join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
  const STORE_CREDIT = "# Requirements\n\nFR1 refunds, by store credit too.\n";
  const amendmentsOf = (home: PlanHome, unit: string) => ((planWordAt(home, unit) as { amendments?: unknown[] } | undefined)?.amendments ?? []).length;
  // A file of the lead's own from before their message (their text, a draft they were shown), dated an hour back: one
  // written at or after their message waits for their yes, and the cases that call this are about what a send does.
  function fileOf(home: { dir: string }, text: string, name = "new-requirements.md"): string {
    const file = join(home.dir, name);
    writeFileSync(file, text);
    const before = new Date(Date.now() - 3_600_000);
    utimesSync(file, before, before);
    return file;
  }

  test("the lead's own change to a shared input, given as a file, goes on the plan and reaches every team building with it once", () => {
    const { home, alice } = refundsTakenInClone();
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    // The stage that made it has its receipt, which the lead's change renews with their words.
    receiptHere(home.dir);
    fetchRecords(home.dir);
    next(home.dir);
    const rows = amendedRows(home.dir).length;
    const answered = readAuditShardEvents(home.dir).filter((row) => row.event === "QUESTION_ANSWERED").length;
    const words = "add refunds by store credit to the requirements and send it to the teams";
    const id = leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, "requirements.md", words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({
      changed: true,
      input: REQUIREMENTS,
      notice: "The requirements are changed here and on the plan, for refunds and checkout-ui: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
    });
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(STORE_CREDIT);
    expect(planText(home)).toBe(STORE_CREDIT.trim());
    for (const unit of ["refunds", "checkout-ui"]) {
      expect(amendmentsOf(home, unit), unit).toBe(1);
      expect((planWordAt(home, unit) as { answers?: unknown[] }).answers ?? [], unit).toEqual([]);
    }
    // The lead's words on the record, with the message they came in, and no team named as proposing it.
    const added = amendedRows(home.dir).slice(rows);
    expect(added.length).toBeGreaterThan(0);
    for (const row of added) {
      expect(auditBlockField(row.block, "Input")).toBe(REQUIREMENTS);
      expect(auditBlockField(row.block, "Person Words")).toBe(words);
      expect(auditBlockField(row.block, "Message Id")).toBe(id);
      expect(auditBlockField(row.block, "Proposed By")).toBeNull();
    }
    expect(readAuditShardEvents(home.dir).filter((row) => row.event === "QUESTION_ANSWERED").length).toBe(answered);
    for (const [dir, unit] of [[alice, "refunds"], [bob, "checkout-ui"]] as const) {
      fetchRecords(dir);
      const line = `lead changed the requirements in the plan; ${unit} uses the new version from here.`;
      expect(notices(next(dir)), unit).toContain(line);
      expect(notices(next(dir)), unit).not.toContain(line);
    }
  });

  // The road this is for: the lead is idle while the teams work. A team takes its Unit after the lead's last step,
  // then the lead says the change, and the agent runs the one step with no step of the lead's before it.
  test("a team that took its Unit after the lead's last step gets the lead's own change at once, is named, and hears it once", () => {
    const { home } = refundsTakenInClone();
    fetchRecords(home.dir);
    next(home.dir);
    const bob = cloneOf(home.remote, "bob");
    expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
    const words = "add refunds by store credit to the requirements and send it to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds and checkout-ui: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.");
    expect(amendmentsOf(home, "checkout-ui")).toBe(1);
    fetchRecords(bob);
    const line = "lead changed the requirements in the plan; checkout-ui uses the new version from here.";
    expect(notices(next(bob))).toContain(line);
    expect(notices(next(bob))).not.toContain(line);
  });

  // A live run on Claude Code: the agent gave the lead's form the path of the lead's own copy, as it had just read it,
  // and was refused; it sent it again by the file's name. That path is the input.
  test("the lead's own copy named by its path, in full or from the project and with either slash, is that input; another path is refused and nothing is written", () => {
    const { home, record } = refundsTakenInClone();
    fetchRecords(home.dir);
    next(home.dir);
    const fromProject = ["aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")];
    const own: Array<[string, string]> = [
      [homeCopyOf(home), "# Requirements\n\nFR1 refunds, by store credit too.\n"],
      [fromProject.join("/"), "# Requirements\n\nFR1 refunds, by store credit or card.\n"],
      [fromProject.join("\\"), "# Requirements\n\nFR1 refunds, by store credit, card or cash.\n"],
    ];
    for (const [given, text] of own) {
      const words = `send this version of the requirements to the teams: ${text.split("\n")[2]}`;
      leadSays(home.dir, words);
      const sent = leadsOwnChange(home.dir, given, words, fileOf(home, text));
      expect(sent.status, `${given}: ${sent.out}`).toBe(0);
      expect(sent.json, given).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
      });
      expect(planText(home), given).toBe(text.trim());
    }
    const plan = planText(home);
    const sentSoFar = amendmentsOf(home, "refunds");
    const copy = readFileSync(homeCopyOf(home), "utf-8");
    // Another file of the project, a path outside it, and a team's copy of the same input.
    const elsewhere = [
      ["aidlc", "spaces", "default", "intents", HOME_RECORD, "aidlc-state.md"].join("/"),
      join(tempDir("outside"), "requirements.md"),
      join(record, ...REQUIREMENTS.split("/")),
      relative(home.dir, join(record, ...REQUIREMENTS.split("/"))),
    ];
    for (const given of elsewhere) {
      leadSays(home.dir, "send it to the teams");
      const refused = leadsOwnChange(home.dir, given, "send it to the teams", fileOf(home, "# Requirements\n\nFR1 nothing.\n"));
      expect(refused.status, given).not.toBe(0);
      const said = String(refused.json?.error ?? refused.out);
      expect(said, given).toStartWith(`${given} is not one of the files I can change for the teams (`);
      expect(said, given).toEndWith("), so nothing was changed.");
    }
    expect(planText(home)).toBe(plan);
    expect(amendmentsOf(home, "refunds")).toBe(sentSoFar);
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
  });

  test("with no team taking a Unit that reads it, the lead's own change goes on the plan and the line names nobody", () => {
    const { home } = refundsTakenInClone();
    expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
    const words = "put refunds by store credit in the requirements";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({
      changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
    });
    expect(planText(home)).toBe(STORE_CREDIT.trim());
  });

  // The lead's own change reaches a Unit already done and merged: it is not rebuilt, and the lead decides what comes
  // of it, as for a change the lead approved.
  test("the lead's own change reaching a Unit already done and merged says it is not rebuilt, and to whom it goes back", () => {
    const { home, hosts, alice, record } = refundsTakenInClone();
    codeGenerated(alice, record);
    expect(run(UNIT, ["push"], alice).status).toBe(0);
    mergeOnHost(hosts["checkout-api"], "refunds", "squash");
    mergeOnHost(hosts.billing, "refunds", "squash");
    fetchRecords(home.dir);
    next(home.dir);
    expect(planWordAt(home, "refunds")).toMatchObject({ done: true });
    const words = "put refunds by store credit in the requirements and send it to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({
      changed: true,
      input: REQUIREMENTS,
      notice: "The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. " +
        "refunds is already done, so it is not rebuilt, and AI-DLC sends no notice of the change: alice hears it from you. " +
        "Say if you want refunds sent back to alice, or built here. Say if you want the ones that were there back.",
    });
    expect(planText(home)).toBe(STORE_CREDIT.trim());
    fetchRecords(alice);
    expect(notices(next(alice))).toContain(
      "lead changed the requirements in the plan, and refunds is already done. Do you want me to start follow-up work for it?",
    );
  });

  test("a change the plan and every team already have sends nothing and says so", () => {
    const { home } = refundsTakenInClone();
    receiptHere(home.dir);
    const rows = amendedRows(home.dir).length;
    const words = "send the requirements to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, readFileSync(homeCopyOf(home), "utf-8")));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({ changed: false, input: REQUIREMENTS, notice: "The requirements are as the plan has them, so there is no change to send." });
    expect(amendedRows(home.dir).length).toBe(rows);
    expect(amendmentsOf(home, "refunds")).toBe(0);
  });

  test("a team's proposal waiting when the lead changes the input keeps waiting, its copy kept, and its answer goes onto the lead's text", () => {
    const { home, alice, record } = proposed();
    const words = "call them the requirements for the checkout, and send that to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, "# Requirements for the checkout\n\nFR1 refunds.\n"));
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.");
    // Her copy stays the one she proposed while her change waits.
    fetchRecords(alice);
    next(alice);
    expect(readFileSync(join(record, ...REQUIREMENTS.split("/")), "utf-8")).toBe("# Requirements\n\nFR1 refunds, partial amounts too.\n");
    // Her change still waits, and approving it puts it onto the lead's text.
    expect(next(home.dir).ask_type).toBe("unit-amend");
    const approved = run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes, partial refunds"], home.dir);
    expect(approved.status, approved.out).toBe(0);
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe("# Requirements for the checkout\n\nFR1 refunds, partial amounts too.\n");
  });

  test("the lead's next step after their own change says and writes nothing more of it", () => {
    const { home } = refundsTakenInClone();
    receiptHere(home.dir);
    next(home.dir);
    const words = "send refunds by store credit to the teams";
    leadSays(home.dir, words);
    expect(leadsOwnChange(home.dir, REQUIREMENTS, words, fileOf(home, STORE_CREDIT)).status).toBe(0);
    const rows = amendedRows(home.dir).length;
    const step = personsNext(home.dir, personsChat(LEAD_CHAT), LEAD_CHAT);
    expect(notices(step).join(" "), JSON.stringify(step).slice(0, 400)).not.toContain("requirements you changed");
    expect(amendmentsOf(home, "refunds")).toBe(1);
    expect(amendedRows(home.dir).length).toBe(rows);
  });

  test("with no word of the lead's behind it, the lead's own change is refused and nothing is written", () => {
    const { home } = refundsTakenInClone();
    const copy = readFileSync(homeCopyOf(home), "utf-8");
    const plan = planText(home);
    const refused = leadsOwnChange(home.dir, REQUIREMENTS, "store credit", fileOf(home, STORE_CREDIT));
    expect(refused.status).not.toBe(0);
    expect(String(refused.json?.error)).toStartWith("A change to the requirements is the person's own word: ask them first, then run this with their words.");
    expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
    expect(planText(home)).toBe(plan);
    expect(amendmentsOf(home, "refunds")).toBe(0);
  });

  test("a file name that is no shared input, or matches two, is refused naming the shared inputs, and nothing is written", () => {
    const { home } = refundsTakenInClone();
    const words = "change the notes for the teams";
    leadSays(home.dir, words);
    const none = leadsOwnChange(home.dir, "nosuch.md", words, fileOf(home, "notes\n"));
    expect(none.status).not.toBe(0);
    const said = String(none.json?.error ?? none.out);
    expect(said).toStartWith("nosuch.md is not one of the files I can change for the teams (");
    expect(said).toEndWith("), so nothing was changed.");
    for (const name of ["requirements.md", "unit-of-work.md", "contract-summary.md"]) expect(said).toContain(name);
    expect(said).not.toContain("unit-of-work-dependency.md");
    // Each name once, though two stages each have a traceability.json.
    expect(said.match(/traceability\.json/g)).toHaveLength(1);
    const two = leadsOwnChange(home.dir, "traceability.json", words, fileOf(home, "notes\n"));
    expect(two.status).not.toBe(0);
    const which = String(two.json?.error ?? two.out);
    expect(which).toStartWith("traceability.json could be ");
    expect(which).toContain("inception/requirements-analysis/traceability.json");
    expect(which).toContain("inception/units-generation/traceability.json");
    expect(which).toEndWith(", so nothing was changed. Say which one you mean.");
    expect(amendmentsOf(home, "refunds")).toBe(0);
  });

  test("a Unit name without an answer, or an answer without a Unit name, is refused with the usage, and nothing is written", () => {
    const { home } = proposed();
    leadSays(home.dir, "approve it");
    for (const args of [["refunds", "--input", REQUIREMENTS], ["--input", REQUIREMENTS, "--answer", "approve"]]) {
      const refused = run(UNIT, ["amend", ...args, "--person-words", "approve it"], home.dir, personsChat(LEAD_CHAT));
      expect(refused.status, args.join(" ")).not.toBe(0);
      expect(String(refused.json?.error ?? refused.out), args.join(" ")).toContain(
        "or unit amend --input <file> [--file <file with the lead's new text>] [--message <id>] (--request-file <file> | --person-words <text>) " +
          "for the lead's own change",
      );
    }
    const word = planWordAt(home, "refunds") as { answers?: unknown[]; amendments?: unknown[] } | undefined;
    expect([word?.answers ?? [], word?.amendments ?? []]).toEqual([[], []]);
  });

  test("the lead's copy written with CRLF sends the same text as one with LF", () => {
    const { home } = refundsTakenInClone();
    writeFileSync(homeCopyOf(home), STORE_CREDIT.replace(/\n/g, "\r\n"));
    const words = "send my edit of the requirements to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.changed).toBe(true);
    expect(planText(home)).toBe(STORE_CREDIT.trim());
    leadSays(home.dir, "send it again");
    const again = leadsOwnChange(home.dir, REQUIREMENTS, "send it again", fileOf(home, STORE_CREDIT));
    expect(again.json).toEqual({ changed: false, input: REQUIREMENTS, notice: "The requirements are as the plan has them, so there is no change to send." });
  });

  test("the lead's team step tells the agent the lead's own form for a change to a shared input", () => {
    const { home } = refundsTakenInClone();
    const note = String(next(home.dir).board_note);
    expect(note).toContain("when they ask to change a shared input themselves, or to send their change of one to the teams, run `");
    expect(note).toContain(" amend --input <file> [--file <file with their new text>] ");
    expect(note).toContain("(show them the text first when you wrote it)");
  });

  // The lead's own change whose text the agent wrote since their last message waits for their next word, by the rule a
  // stage's gate keeps: a reply sent by the time what it shows was last written did not see it (answeredBeforeShownStep).
  // It was written since when the write hook's row on the lead's copy comes after their message, or when the file given
  // holds another text than their copy and that file's own time is at or after their message. The lead reads how long
  // the new text is against the one on the plan, and only their reply after it sends it.
  describe("the lead's own change, shown before it goes", () => {
    const LEAD_COPY = ["aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/")].join("/");
    const UNIT_OF_WORK = "inception/units-generation/unit-of-work.md";
    const ASKED = "add refunds by store credit to the requirements and send it to the teams";
    const WAIVED = "add refunds by store credit to the requirements and send it to the teams, no need to show me";
    // The fixture's requirements and every text sent here are three lines long, unless a case says otherwise.
    const CHANGED = "The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.";
    const BY_CARD = "# Requirements\n\nFR1 refunds, by store credit or card.\n";
    const WITHIN_30_DAYS = "# Requirements\n\nFR1 refunds, by store credit too, within 30 days.\n";
    const WHO_LEADS = "Your change to the requirements is the lead's word, and fixture's plan was not made here, so I have not written it. " +
      "Do you lead fixture from here?";
    const lead = personsChat(LEAD_CHAT);
    const copyIn = (dir: string, input = REQUIREMENTS): string => join(dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...input.split("/"));

    // A text the agent writes in a file of its own, in the folder the runs had it in, written now: after the lead's
    // message, or in its second, which a hold takes as after it. The line names it from the project folder.
    const ANSWER_TEXT = "aidlc/.aidlc-engine/answer-text";
    function draftOf(dir: string, name: string, text: string): string {
      mkdirSync(join(dir, ...ANSWER_TEXT.split("/")), { recursive: true });
      const file = join(dir, ...ANSWER_TEXT.split("/"), name);
      writeFileSync(file, text);
      return file;
    }

    // What each SHARED_INPUT_AMENDED row a send wrote after `from` keeps of the lead's word: one per finished stage
    // whose receipt names the input, so at least one where receiptHere made one.
    function expectSentRows(dir: string, from: number, kept: { words: string | null; id: string | null }): void {
      const added = amendedRows(dir).slice(from);
      expect(added.length).toBeGreaterThan(0);
      for (const row of added) {
        expect({ words: auditBlockField(row.block, "Person Words"), id: auditBlockField(row.block, "Message Id") }).toEqual(kept);
      }
    }

    // The step the agent is handed when it named a message from before the text and a later reply of the lead's came
    // after it: that reply and when it was sent, to name if it answered the send, and nothing for the lead. The
    // owner's frame (messageRetryStep) is pinned; the decision's own words inside it are the build's.
    function expectReplyNamed(said: string, dir: string, later: string, earlier: string): void {
      expect(said).toStartWith(`If their message ${later} (sent ${sentAt(dir, later)}) answered `);
      expect(said).toContain(" with --message <id>, without asking them again; otherwise show ");
      expect(said).toContain(` and end your turn; their next reply answers it. Nothing is recorded yet: their message ${earlier} came before `);
      expect(said).toEndWith(" was last written, so it does not answer it.");
      expect(said).not.toContain("not sent yet");
    }

    // The lead's word, then the agent's edit of their copy a second later, then its command with their words in the
    // request file: held, and nothing written but the agent's edit.
    function heldAfterTheirWord() {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const rows = amendedRows(home.dir).length;
      const first = leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const asked = ["amend", "--input", REQUIREMENTS, ...wordsInFile(home.dir, ASKED)];
      const held = run(UNIT, asked, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, asked) });
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(STORE_CREDIT);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(amendedRows(home.dir).length).toBe(rows);
      expect(readFileSync(join(home.dir, ...AMEND_REQUEST.split("/")), "utf-8")).toBe(`${ASKED}\n`);
      return { home, first, asked };
    }

    test("the lead's copy the agent changed after their message is not sent yet: the lead hears where the new text is, and nothing is written", () => {
      heldAfterTheirWord();
    });

    // An agent can edit the lead's copy in place, then copy it into a folder of its own with its shell in the same
    // line as the command.
    test("the lead's copy the agent changed and copied to a file of its own, given in the same command, is held naming the lead's copy, and their yes sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const own = join(home.dir, "aidlc", ".aidlc-engine", "amend-text", "requirements.md");
      const copied = (): void => {
        mkdirSync(join(home.dir, "aidlc", ".aidlc-engine", "amend-text"), { recursive: true });
        writeFileSync(own, readFileSync(homeCopyOf(home), "utf-8"));
      };
      copied();
      const plain = ["amend", "--input", REQUIREMENTS, ...wordsInFile(home.dir, ASKED)];
      const held = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", own, ...plain.slice(3)], home.dir, lead);
      expect(held.status, held.out).toBe(1);
      // The file the next word reads: the lead's copy, so the same command leaves the agent's own file off.
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, plain) });
      expect(planText(home)).toBe(plan);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      // What the agent's line ran around the command is made again with it; the same command reads none of it.
      copied();
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, plain, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    test("after a hold, a word the lead fixes by hand in the file the line names is what goes on their yes", () => {
      // The lead's copy named: their fix goes on the plan and stays in their copy.
      {
        const { home } = refundsTakenInClone();
        leadSays(home.dir, ASKED);
        stepASecond();
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        const own = join(home.dir, "aidlc", ".aidlc-engine", "amend-text", "requirements.md");
        mkdirSync(join(home.dir, "aidlc", ".aidlc-engine", "amend-text"), { recursive: true });
        writeFileSync(own, STORE_CREDIT);
        const plain = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
        const held = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", own, "--person-words", ASKED], home.dir, lead);
        expect(held.status, held.out).toBe(1);
        expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, plain) });
        writeFileSync(homeCopyOf(home), WITHIN_30_DAYS);
        stepASecond();
        leadSays(home.dir, "yes, send it");
        const sent = run(UNIT, plain, home.dir, lead);
        expect(sent.status, sent.out).toBe(0);
        expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
        expect(planText(home)).toBe(WITHIN_30_DAYS.trim());
        expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(WITHIN_30_DAYS);
      }
      // A file of the agent's own whose text is not the lead's copy's: the line names it, by its full path outside the
      // project, the same command keeps it, and the fix in it goes, over the lead's copy as a send writes it.
      {
        const { home } = refundsTakenInClone();
        leadSays(home.dir, ASKED);
        stepASecond();
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        const draft = join(tempDir("lead-draft"), "requirements.md");
        writeFileSync(draft, BY_CARD);
        const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
        const held = run(UNIT, args, home.dir, lead);
        expect(held.status, held.out).toBe(1);
        expect(held.json).toEqual({ error: heldLine("requirements", "refunds", draft.replace(/\\/g, "/"), 3, 3), again: againOf(home.dir, args) });
        const fixed = "# Requirements\n\nFR1 refunds, by store credit or card, within 30 days.\n";
        writeFileSync(draft, fixed);
        stepASecond();
        leadSays(home.dir, "yes, send it");
        const sent = run(UNIT, args, home.dir, lead);
        expect(sent.status, sent.out).toBe(0);
        expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
        expect(planText(home)).toBe(fixed.trim());
        expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(fixed);
      }
    });

    test("the lead's yes after a hold runs the same command with the request file kept: their yes is on the record, and the plan gets the request's words", () => {
      const { home, first, asked } = heldAfterTheirWord();
      const rows = amendedRows(home.dir).length;
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      expect(yes).not.toBe(first);
      const sent = run(UNIT, asked, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
      const amended = ((planWordAt(home, "refunds") as { amendments?: Array<{ words?: string }> } | undefined)?.amendments ?? []);
      expect(amended.map((entry) => entry.words)).toEqual([ASKED]);
      // Spent once the command did its work, as after any step.
      expect(existsSync(join(home.dir, ...AMEND_REQUEST.split("/")))).toBe(false);
    });

    // An agent can name the lead's first message on its own. Either spelling of --message is the same flag to the
    // reader, so the same command drops both, or the run after the lead's yes would name the old one.
    test("the agent naming the lead's message from before the text: with no later reply, the lead's line and a command naming no message; with one, the agent is handed it, the lead is told nothing, and it sends", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const first = leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const named = (message: string[]) => run(UNIT, ["amend", "--input", REQUIREMENTS, ...message, "--person-words", ASKED], home.dir, lead);
      const spellings = [["--message", first], [`--message=${first}`]];
      for (const spelling of spellings) {
        const held = named(spelling);
        expect(held.status, held.out).toBe(1);
        expect(held.json, spelling.join(" ")).toEqual({
          error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3),
          again: againOf(home.dir, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED]),
        });
      }
      stepASecond();
      const later = leadSays(home.dir, "Yes, send it.");
      for (const spelling of spellings) {
        const step = named(spelling);
        expect(step.status, step.out).toBe(1);
        expectReplyNamed(String(step.json?.error), home.dir, later, first);
        // The step alone: a command beside it would take the newest reply as the word, unread.
        expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      }
      expect(planText(home)).toBe(plan);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      const rows = amendedRows(home.dir).length;
      const sent = named(["--message", later]);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: later });
    });

    test("a message of the lead's in the same second as the agent's edit did not see it: held", () => {
      const { home } = refundsTakenInClone();
      // The edit, then the message, kept as sent in the edit row's own second.
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const id = leadSays(home.dir, ASKED);
      const edit = readAuditShardEvents(home.dir).findLast((row) => row.event === "ARTIFACT_UPDATED");
      expect(edit, "no edit row for the lead's copy").toBeDefined();
      sentInSecond(home.dir, id, edit!.timestamp);
      const held = leadsOwnChange(home.dir, REQUIREMENTS, ASKED);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3),
        again: againOf(home.dir, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED]),
      });
    });

    test("in a checkout that does not lead the work, the lead is asked first whether they lead it, their yes says the change is held for them to read, and their reply after the text sends it", () => {
      // The lead's work in a checkout that did not make its plan.
      const { plan, carl: elsewhere } = teammateWithLeadsWork();
      const text = planText(plan);
      const first = leadSays(elsewhere, ASKED);
      stepASecond();
      agentWrites(elsewhere, copyIn(elsewhere), STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
      const asked = run(UNIT, args, elsewhere, lead);
      expect(asked.status, asked.out).toBe(1);
      expect(asked.json?.error).toBe(WHO_LEADS);
      const onYes = String(asked.json?.on_yes);
      expect(onYes).toContain("\"Yes, I lead it from here\" (I'll record that, show you where the work stands, then hold your change to the " +
        "requirements for you to read. From then on ");
      // The command after their yes names the message the change came in, so the yes is never taken as the word for the text.
      expect(onYes).toContain(`then \`${againOf(elsewhere, args, first)}\` in the same turn`);
      expect(planText(plan)).toBe(text);
      expect(amendmentsOf(plan, "refunds")).toBe(0);
      stepASecond();
      const yes = leadSays(elsewhere, "Yes, I lead it from here");
      const here = run(UNIT, ["lead-here"], elsewhere, lead);
      expect(String(here.json?.notice), here.out).toBe("This checkout carries the work on as yours, the lead's, from here.");
      next(elsewhere, lead);
      // Their yes answered who leads, not the text: the agent is handed it to read, and the lead is told nothing.
      const step = run(UNIT, [...args, "--message", first], elsewhere, lead);
      expect(step.status, step.out).toBe(1);
      expectReplyNamed(String(step.json?.error), elsewhere, yes, first);
      // No command beside the step: run as given it would take "Yes, I lead it from here" as the word for the text.
      expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      expect(planText(plan)).toBe(text);
      expect(amendmentsOf(plan, "refunds")).toBe(0);
      // The agent shows the text, and the lead's reply after it sends it.
      const word = leadSays(elsewhere, "Yes, send it.");
      const sent = run(UNIT, [...args, "--message", word], elsewhere, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(plan)).toBe(STORE_CREDIT.trim());
      expect(amendmentsOf(plan, "refunds")).toBe(1);
    });

    test("in a checkout that does not lead the work, a file the agent gave that only repeats the lead's copy is left out of the command after their yes, as on a hold", () => {
      const { carl: elsewhere } = teammateWithLeadsWork();
      const first = leadSays(elsewhere, ASKED);
      stepASecond();
      agentWrites(elsewhere, copyIn(elsewhere), STORE_CREDIT);
      const own = join(elsewhere, "aidlc", ".aidlc-engine", "amend-text", "requirements.md");
      mkdirSync(join(elsewhere, "aidlc", ".aidlc-engine", "amend-text"), { recursive: true });
      writeFileSync(own, STORE_CREDIT);
      const asked = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", own, "--person-words", ASKED], elsewhere, lead);
      expect(asked.status, asked.out).toBe(1);
      expect(asked.json?.error).toBe(WHO_LEADS);
      const plain = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
      expect(String(asked.json?.on_yes)).toContain(`then \`${againOf(elsewhere, plain, first)}\` in the same turn`);
    });

    test("the lead's own command at their terminal sends the text written since their last chat message, never held", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const held = leadsOwnChange(home.dir, REQUIREMENTS, ASKED);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3),
        again: againOf(home.dir, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED]),
      });
      // Their own terminal (commandAtPersonsTerminal) brings no message, as only the prompt hook keeps one, so a hold
      // there would hold again on every run.
      const terminal: NodeJS.ProcessEnv = { ...ENV, AIDLC_TEST_CONFIG_TTY: "1", TERM_PROGRAM: "", AIDLC_UNATTENDED: "0" };
      for (const key of Object.keys(terminal)) {
        if (/^(?:CLAUDECODE|CLAUDE_CODE_|CODEX_|CURSOR_|KIRO_|OPENCODE|COPILOT_|VSCODE_)/i.test(key)) delete terminal[key];
      }
      for (const key of ["AIDLC_SKIP_HUMAN_PRESENCE_GUARD", "AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE"]) delete terminal[key];
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--person-words", "send my change to the teams"], home.dir, terminal);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    // A run nobody attends has no next word to wait for, as the rule's other users have it.
    test("with the presence check switched off, a change the agent wrote after the lead's message goes at once", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--person-words", ASKED], home.dir, { ...lead, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" });
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    test("the line on a hold, for one input and for several, names the Units that would hear it, or none", () => {
      const NEW_UNITS = "# Units of work\n\nrefunds, checkout-ui, reporting, said the new way.\n";
      const words = "say the unit of work and the requirements the new way, and send them to the teams";
      // One input for one Unit; then, with a second team's take, several Units, joined as the send line joins them.
      {
        const { home } = refundsTakenInClone();
        leadSays(home.dir, words);
        stepASecond();
        agentWrites(home.dir, copyIn(home.dir, UNIT_OF_WORK), NEW_UNITS);
        const one = leadsOwnChange(home.dir, UNIT_OF_WORK, words);
        expect(one.status, one.out).toBe(1);
        expect(one.json?.error).toBe("The new unit of work is written and not sent yet, so you can read it first: it has 3 lines, and the one on " +
          "the plan has 3. Say yes and it replaces the one on the plan, for refunds, or say what to change. It is in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/units-generation/unit-of-work.md");
        const bob = cloneOf(home.remote, "bob");
        expect(takeIn("web", ["checkout-ui", ...planFrom(home)], bob).status).toBe(0);
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        const several = leadsOwnChange(home.dir, REQUIREMENTS, words);
        expect(several.status, several.out).toBe(1);
        expect(several.json?.error).toBe("The new requirements are written and not sent yet, so you can read them first: they have 3 lines, and the " +
          "ones on the plan have 3. Say yes and they replace the ones on the plan, for refunds and checkout-ui, or say what to change. They are in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/requirements-analysis/requirements.md");
      }
      // With no team taking a Unit that reads them, no Units are named.
      {
        const { home } = refundsTakenInClone();
        expect(run(UNIT, ["release", "refunds"], home.dir).status).toBe(0);
        leadSays(home.dir, words);
        stepASecond();
        agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
        agentWrites(home.dir, copyIn(home.dir, UNIT_OF_WORK), NEW_UNITS);
        const several = leadsOwnChange(home.dir, REQUIREMENTS, words);
        expect(several.status, several.out).toBe(1);
        expect(several.json?.error).toBe("The new requirements are written and not sent yet, so you can read them first: they have 3 lines, and the " +
          "ones on the plan have 3. Say yes and they replace the ones on the plan, or say what to change. They are in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/requirements-analysis/requirements.md");
        const one = leadsOwnChange(home.dir, UNIT_OF_WORK, words);
        expect(one.status, one.out).toBe(1);
        expect(one.json?.error).toBe("The new unit of work is written and not sent yet, so you can read it first: it has 3 lines, and the one on " +
          "the plan has 3. Say yes and it replaces the one on the plan, or say what to change. It is in " +
          "aidlc/spaces/default/intents/fixture-8000000000000001/inception/units-generation/unit-of-work.md");
      }
    });

    // One line is said as one, and an input the plan holds none of yet is one a yes puts there. No Unit holds a text
    // the plan never had, so that form names none.
    test("the line on a hold counts one line as one, and says when the plan has none of the input yet", () => {
      const { home } = refundsTakenInClone();
      const words = "put refunds by store credit in the requirements and start the traceability record, and send them to the teams";
      leadSays(home.dir, words);
      const short = draftOf(home.dir, "requirements.md", "FR1 refunds, by store credit too.\n");
      const one = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", short, "--person-words", words], home.dir, lead);
      expect(one.status, one.out).toBe(1);
      expect(one.json?.error).toBe("The new requirements are written and not sent yet, so you can read them first: they have 1 line, and the ones " +
        "on the plan have 3. Say yes and they replace the ones on the plan, for refunds, or say what to change. They are in " +
        `${ANSWER_TEXT}/requirements.md`);
      const input = "inception/requirements-analysis/traceability.json";
      expect(existsSync(copyIn(home.dir, input))).toBe(false);
      const record = draftOf(home.dir, "traceability.json", "{}\n");
      const none = run(UNIT, ["amend", "--input", input, "--file", record, "--person-words", words], home.dir, lead);
      expect(none.status, none.out).toBe(1);
      expect(none.json?.error).toBe("The new traceability.json is written and not sent yet, so you can read it first: it has 1 line, and there is " +
        `none on the plan yet. Say yes and it goes on the plan, or say what to change. It is in ${ANSWER_TEXT}/traceability.json`);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(existsSync(copyIn(home.dir, input))).toBe(false);
    });

    // Lines are counted as a person reads them, the same way in both texts.
    test("the line on a hold counts a CRLF text as one with LF, a last line with no line break as a line, and an empty text as none", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      const texts: Array<[string, number]> = [
        ["# Requirements\r\n\r\nFR1 refunds, by store credit too.\r\nFR2 refunds within 30 days.\r\n", 4],
        ["# Requirements\n\nFR1 refunds, by store credit too.", 3],
        ["", 0],
      ];
      for (const [text, lines] of texts) {
        const draft = draftOf(home.dir, "requirements.md", text);
        const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
        const held = run(UNIT, args, home.dir, lead);
        expect(held.status, held.out).toBe(1);
        expect(held.json, JSON.stringify(text)).toEqual({
          error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, lines, 3), again: againOf(home.dir, args),
        });
      }
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    // A text the agent wrote outside the record leaves no edit row; its file's own time says it was written after the
    // lead's message, so it waits as their copy would, and their copy stays as it was.
    test("a text the agent wrote in a file of its own after the lead's message, their copy untouched, is held naming that file and both lengths, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const copy = readFileSync(homeCopyOf(home), "utf-8");
      const rows = amendedRows(home.dir).length;
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(amendedRows(home.dir).length).toBe(rows);
    });

    // The agent edited the lead's copy, then gave a note of its own with another text: the note is what a yes sends, so
    // the line names it and counts it.
    test("the lead's copy the agent changed after their message, then a file of its own with another text given in the command: held, naming that file and both lengths, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const note = draftOf(home.dir, "requirements-note.md", `${STORE_CREDIT}FR2 refunds within 30 days.\n`);
      const args = ["amend", "--input", REQUIREMENTS, "--file", note, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements-note.md`, 4, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(STORE_CREDIT);
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    // The run this is for, in its lead's own words: one message asked for the change and its send; the agent edited
    // their copy six times, then gave a six-line note of its own as the text, and the note went over a 189-line text on
    // the plan unread. That run changed the contract summary; here the requirements carry its shape, the long text put
    // on the plan first by the lead's own form from their own edit of their copy, which goes at once.
    test("the run where a six-line note of the agent's went over a 189-line text: held and nothing written, with both lengths, and the lead's yes sends it saying both", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const LONG = `# Requirements\n\n${Array.from({ length: 187 }, (_, at) => `FR${at + 1} refunds, rule ${at + 1}.`).join("\n")}\n`;
      writeFileSync(homeCopyOf(home), LONG);
      leadSays(home.dir, "send my requirements to the teams");
      const long = leadsOwnChange(home.dir, REQUIREMENTS, "send my requirements to the teams");
      expect(long.json, long.out).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 189 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
      });
      const words = "Please change the contract summary: when too many requests come in, the API answers 429 with the code RETRY_LATER " +
        "and says when to try again. Send that to the teams.";
      leadSays(home.dir, words);
      let edited = LONG;
      for (let edit = 1; edit <= 6; edit++) {
        edited = `${edited}FR${187 + edit} too many requests, step ${edit}.\n`;
        agentWrites(home.dir, homeCopyOf(home), edited);
      }
      const NOTE = "# Too many requests\n\nWhen too many requests come in, the API answers 429.\nIts error code is RETRY_LATER.\n" +
        "The answer says when to try again.\nA client waits that long before it tries again.\n";
      const note = draftOf(home.dir, "requirements-retry-later.txt", NOTE);
      const args = ["amend", "--input", REQUIREMENTS, "--file", note, "--person-words", words];
      const rows = amendedRows(home.dir).length;
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements-retry-later.txt`, 6, 189), again: againOf(home.dir, args),
      });
      expect(planText(home)).toBe(LONG.trim());
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(edited);
      expect(amendmentsOf(home, "refunds")).toBe(1);
      expect(amendedRows(home.dir).length).toBe(rows);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 6 lines, and the ones on the plan had 189. Say if you want the ones that were there back.",
      });
      expect(planText(home)).toBe(NOTE.trim());
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(NOTE);
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // The way back the send line names: the text that was there is at the plan's previous tip, read here as planText
    // reads the plan, and the agent sends it by the same command, which waits with its own two lengths and goes on the
    // lead's yes.
    test("the text that was there goes back by the same command: held with its own two lengths, then sent on the lead's yes", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const before = planText(home);
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", `${STORE_CREDIT}FR2 refunds within 30 days.\n`);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      expect(run(UNIT, args, home.dir, lead).status).toBe(1);
      stepASecond();
      leadSays(home.dir, "Yes, send it.");
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds: they have 4 lines, and the ones on the plan " +
        "had 3. Say if you want the ones that were there back.");
      const BACK = "send the requirements that were there back to the teams";
      leadSays(home.dir, BACK);
      const old = git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}~1:inputs/${REQUIREMENTS}`]);
      expect(old).toBe(before);
      const back = draftOf(home.dir, "requirements-back.md", `${old}\n`);
      const backArgs = ["amend", "--input", REQUIREMENTS, "--file", back, "--person-words", BACK];
      const held = run(UNIT, backArgs, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({
        error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements-back.md`, 3, 4), again: againOf(home.dir, backArgs),
      });
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const restored = run(UNIT, backArgs, home.dir, lead);
      expect(restored.status, restored.out).toBe(0);
      expect(restored.json).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 3 lines, and " +
          "the ones on the plan had 4. Say if you want the ones that were there back.",
      });
      expect(planText(home)).toBe(before);
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // Their reply in the same second as the file's write is one they sent by the time it was written. The three stamps
    // are one second, the reply's turn row's own: the reply is kept as sent then, and the file is dated then with
    // utimesSync, so the tie does not hang on how fast the box runs.
    test("after a hold on a file of the agent's own, a reply in the same second as the file's write is held, and one after it sends it with that reply on the record", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const line = { error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) };
      expect(run(UNIT, args, home.dir, lead).json).toEqual(line);
      const tie = leadSays(home.dir, "Yes, send it.");
      const turn = readAuditShardEvents(home.dir).findLast((row) => row.event === "HUMAN_TURN" && auditBlockField(row.block, "Message Id") === tie);
      expect(turn, "no turn row for the reply").toBeDefined();
      sentInSecond(home.dir, tie, turn!.timestamp);
      const second = new Date(turn!.timestamp);
      utimesSync(draft, second, second);
      const tied = run(UNIT, args, home.dir, lead);
      expect(tied.status, tied.out).toBe(1);
      expect(tied.json).toEqual(line);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    test("after a hold, the change the lead asks for is made and held again with its new length, and their yes sends that", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
      leadSays(home.dir, "Put the 30 days in too, on a line of its own");
      draftOf(home.dir, "requirements.md", `${STORE_CREDIT}FR2 refunds within 30 days.\n`);
      const again = run(UNIT, args, home.dir, lead);
      expect(again.status, again.out).toBe(1);
      expect(again.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 4, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({
        changed: true, input: REQUIREMENTS, notice: "The requirements are changed here and on the plan, for refunds: they have 4 lines, and the ones on the plan had 3. Say if you want the ones that were there back.",
      });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // The step only the agent reads carries what it would show: the file, and how long it is against the plan's.
    test("the agent naming the lead's message from before a file of its own while a later reply came: it is handed that reply, with the file and both lengths to show, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      const words = "add that reporting waits on refunds to the unit of work, and send it to the teams";
      const first = leadSays(home.dir, words);
      const draft = draftOf(home.dir, "unit-of-work.md", "# Units of work\n\nrefunds, checkout-ui, reporting.\nreporting waits on refunds.\n");
      stepASecond();
      const later = leadSays(home.dir, "and keep the names as they are");
      const step = run(UNIT, ["amend", "--input", UNIT_OF_WORK, "--file", draft, "--message", first, "--person-words", words], home.dir, lead);
      expect(step.status, step.out).toBe(1);
      const said = String(step.json?.error);
      expectReplyNamed(said, home.dir, later, first);
      expect(said).toContain(`otherwise show the new unit of work in ${ANSWER_TEXT}/unit-of-work.md (4 lines; the one on the plan has 3) and end your turn`);
      expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    test("in a checkout that does not lead the work, a file of the agent's own written after the lead's message: who leads is asked first, their yes says the change is held for them to read, and their reply after the file sends it", () => {
      const { plan, carl: elsewhere } = teammateWithLeadsWork();
      const text = planText(plan);
      const first = leadSays(elsewhere, ASKED);
      const draft = draftOf(elsewhere, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const asked = run(UNIT, args, elsewhere, lead);
      expect(asked.status, asked.out).toBe(1);
      expect(asked.json?.error).toBe(WHO_LEADS);
      const onYes = String(asked.json?.on_yes);
      expect(onYes).toContain("\"Yes, I lead it from here\" (I'll record that, show you where the work stands, then hold your change to the " +
        "requirements for you to read. From then on ");
      expect(onYes).toContain(`then \`${againOf(elsewhere, args, first)}\` in the same turn`);
      expect(planText(plan)).toBe(text);
      stepASecond();
      const yes = leadSays(elsewhere, "Yes, I lead it from here");
      expect(run(UNIT, ["lead-here"], elsewhere, lead).status).toBe(0);
      next(elsewhere, lead);
      const step = run(UNIT, [...args, "--message", first], elsewhere, lead);
      expect(step.status, step.out).toBe(1);
      expectReplyNamed(String(step.json?.error), elsewhere, yes, first);
      expect(Object.keys(step.json ?? {}), step.out).toEqual(["error"]);
      expect(planText(plan)).toBe(text);
      const word = leadSays(elsewhere, "Yes, send it.");
      const sent = run(UNIT, [...args, "--message", word], elsewhere, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(plan)).toBe(STORE_CREDIT.trim());
    });

    // An IDE's own terminal is not read as the lead's (commandAtPersonsTerminal), so a file they save after their
    // message reads as one the agent wrote: they meet the line once, and go on with a yes.
    test("a file the lead saved themselves after their message is held once, as one the agent wrote would be, and their yes sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      leadSays(home.dir, "I'm putting my new requirements in new-requirements.md, send them to the teams once it's saved");
      const own = join(home.dir, "new-requirements.md");
      writeFileSync(own, STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", own, "--person-words", "send my new requirements to the teams"];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", "new-requirements.md", 3, 3), again: againOf(home.dir, args) });
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A file system whose clock runs ahead of this computer's (a network drive, a Windows folder read from WSL) would
    // date a write after every yes, so the hold would come back each time; a time ahead of the command's own clock is
    // not read, and the change goes on the lead's word.
    test("a file of the agent's own dated ahead of this computer's clock is not taken as written after the lead's message: it goes on their word", () => {
      const { home } = refundsTakenInClone();
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const ahead = new Date(Date.now() + 3_600_000);
      utimesSync(draft, ahead, ahead);
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED], home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    // A host that passes no text keeps the message with no words: it is still the message the word stands on, so the
    // rule holds, and their next reply sends it on that reply's words.
    test("a message of the lead's whose words the host did not pass on, before a file of the agent's own: held, and their next reply sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const blank = leadSays(home.dir, "");
      expect(blank).not.toBe("");
      expect(readMessage(home.dir, blank)?.words ?? null).toBeNull();
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // Before the plan is shared nothing goes to a team, and a yes would only meet the line that says so: no hold comes
    // before it.
    test("with the plan not shared yet, a text the agent wrote after the lead's message is not held: the lead hears the plan is not shared", () => {
      const home = makeHome({ repos: { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing") } });
      expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
      const id = leadSays(home.dir, ASKED);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--person-words", ASKED];
      const unshared = run(UNIT, args, home.dir, lead);
      expect(unshared.status, unshared.out).toBe(1);
      expect(String(unshared.json?.error)).toStartWith("The plan of fixture is not shared yet, so your change to the requirements is not written.");
      expect(String(unshared.json?.error)).not.toContain("not sent yet");
      expect(unshared.json?.again).toBe(againOf(home.dir, args, id));
    });

    test("the lead's own text for a shared input their record does not hold yet, given as a file, goes at once", () => {
      const { home } = refundsTakenInClone();
      const input = "inception/requirements-analysis/traceability.json";
      expect(existsSync(copyIn(home.dir, input))).toBe(false);
      const words = "send my traceability record to the teams";
      leadSays(home.dir, words);
      const sent = leadsOwnChange(home.dir, input, words, fileOf(home, "{}\n", "traceability.json"));
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({
        changed: true, input, notice: "The traceability.json is changed here and on the plan: it has 1 line, and there was none on the plan before.",
      });
      expect(readFileSync(copyIn(home.dir, input), "utf-8")).toBe("{}\n");
    });

    test("a text the agent wrote before the lead's message, which they saw, goes at once on their word", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = leadsOwnChange(home.dir, REQUIREMENTS, "Yes, send it.");
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A draft shown in an earlier turn and sent on the lead's yes in the next. Dated a minute back with utimesSync: one
    // written in the same second as their yes would read as written by the time they sent it.
    test("a draft the agent wrote in a file of its own before the lead's message, which they saw, goes at once on their word", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const before = new Date(Date.now() - 60_000);
      utimesSync(draft, before, before);
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", "Yes, send it."], home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A file that holds the lead's copy's text, line endings aside, sends nothing they had not got at their message.
    test("a file the agent wrote after the lead's message that only repeats their copy, in CRLF too, is their copy: it goes at once", () => {
      const { home } = refundsTakenInClone();
      writeFileSync(homeCopyOf(home), STORE_CREDIT);
      const words = "I changed the requirements, send them to the teams";
      leadSays(home.dir, words);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT.replace(/\n/g, "\r\n"));
      const sent = run(UNIT, ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", words], home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
    });

    test("the lead's own hand edit of their copy, before or after their message, goes at once", () => {
      const { home } = refundsTakenInClone();
      writeFileSync(homeCopyOf(home), STORE_CREDIT);
      leadSays(home.dir, "I changed the requirements, send them to the teams");
      const before = leadsOwnChange(home.dir, REQUIREMENTS, "I changed the requirements, send them to the teams");
      expect(before.status, before.out).toBe(0);
      expect(before.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      leadSays(home.dir, "I'll fix the wording myself, then send it");
      stepASecond();
      writeFileSync(homeCopyOf(home), WITHIN_30_DAYS);
      const after = leadsOwnChange(home.dir, REQUIREMENTS, "I'll fix the wording myself, then send it");
      expect(after.status, after.out).toBe(0);
      expect(after.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(WITHIN_30_DAYS.trim());
    });

    test("with no message of the lead's kept, or one the store no longer keeps, the change goes at once", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      // A turn whose message was never kept (a host that kept none, a record from an older release).
      appendAuditEntry("HUMAN_TURN", { "Person Reply": ASKED }, home.dir);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      let rows = amendedRows(home.dir).length;
      const unkept = leadsOwnChange(home.dir, REQUIREMENTS, ASKED);
      expect(unkept.status, unkept.out).toBe(0);
      expect(unkept.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expectSentRows(home.dir, rows, { words: null, id: null });
      // A message the store no longer keeps (it keeps a day).
      const words = "and by card too, send it";
      const id = leadSays(home.dir, words);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), BY_CARD);
      forgetMessage(home.dir, id);
      rows = amendedRows(home.dir).length;
      const gone = leadsOwnChange(home.dir, REQUIREMENTS, words);
      expect(gone.status, gone.out).toBe(0);
      expect(gone.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(BY_CARD.trim());
      expectSentRows(home.dir, rows, { words: null, id: null });
    });

    test("a text the agent wrote after the lead's message that the plan already has sends nothing and says so", () => {
      const { home } = refundsTakenInClone();
      const words = "send the requirements to the teams";
      leadSays(home.dir, words);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), readFileSync(homeCopyOf(home), "utf-8"));
      const sent = leadsOwnChange(home.dir, REQUIREMENTS, words);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: false, input: REQUIREMENTS, notice: "The requirements are as the plan has them, so there is no change to send." });
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    test("with a text the agent wrote, no word of the lead's and a name that is no shared input are refused first, and nothing is written", () => {
      const { home } = refundsTakenInClone();
      const plan = planText(home);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const unasked = leadsOwnChange(home.dir, REQUIREMENTS, "store credit");
      expect(unasked.status, unasked.out).toBe(1);
      expect(String(unasked.json?.error)).toStartWith("A change to the requirements is the person's own word: ask them first, then run this with their words.");
      const words = "change the notes for the teams";
      leadSays(home.dir, words);
      stepASecond();
      agentWrites(home.dir, homeCopyOf(home), BY_CARD);
      const none = leadsOwnChange(home.dir, "nosuch.md", words);
      expect(none.status, none.out).toBe(1);
      const said = String(none.json?.error);
      expect(said).toStartWith("nosuch.md is not one of the files I can change for the teams (");
      expect(said).toEndWith("), so nothing was changed.");
      expect(planText(home)).toBe(plan);
      expect(amendmentsOf(home, "refunds")).toBe(0);
    });

    // Their words that they need not see the text lift nothing: the tool reads no meaning in them, and only their reply
    // after the text was written sends it, so they read the line once.
    test("the lead's \"no need to show me\" with their change: they read the line once, with both lengths, and their yes sends it", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      leadSays(home.dir, WAIVED);
      agentWrites(home.dir, homeCopyOf(home), STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--person-words", WAIVED];
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", LEAD_COPY, 3, 3), again: againOf(home.dir, args) });
      expect(planText(home)).toBe(plan);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      stepASecond();
      const yes = leadSays(home.dir, "Yes, send it.");
      const rows = amendedRows(home.dir).length;
      const sent = run(UNIT, args, home.dir, lead);
      expect(sent.status, sent.out).toBe(0);
      expect(sent.json).toEqual({ changed: true, input: REQUIREMENTS, notice: CHANGED });
      expect(planText(home)).toBe(STORE_CREDIT.trim());
      expectSentRows(home.dir, rows, { words: "Yes, send it.", id: yes });
    });

    // A switch an agent adds to send the text unshown is a word the command does not take: its own refusal comes before
    // anything is read or written, and run without it, the change waits.
    test("a switch to send the text unshown is no word of the command: in either spelling it is refused with the usage and nothing is written, and without it the change is held", () => {
      const { home } = refundsTakenInClone();
      receiptHere(home.dir);
      const plan = planText(home);
      const copy = readFileSync(homeCopyOf(home), "utf-8");
      const rows = amendedRows(home.dir).length;
      leadSays(home.dir, ASKED);
      const draft = draftOf(home.dir, "requirements.md", STORE_CREDIT);
      const args = ["amend", "--input", REQUIREMENTS, "--file", draft, "--person-words", ASKED];
      for (const spelling of ["--over-unshown-text", "--over-unshown-text=true"]) {
        const refused = run(UNIT, [...args, spelling], home.dir, lead);
        expect(refused.status, refused.out).toBe(2);
        expect(refused.json?.error, spelling).toBe("unit amend does not take --over-unshown-text");
        expect(String(refused.json?.usage), spelling).toContain(
          "or unit amend --input <file> [--file <file with the lead's new text>] [--message <id>] (--request-file <file> | --person-words <text>) " +
            "for the lead's own change",
        );
      }
      expect(planText(home)).toBe(plan);
      expect(readFileSync(homeCopyOf(home), "utf-8")).toBe(copy);
      expect(amendmentsOf(home, "refunds")).toBe(0);
      expect(amendedRows(home.dir).length).toBe(rows);
      const held = run(UNIT, args, home.dir, lead);
      expect(held.status, held.out).toBe(1);
      expect(held.json).toEqual({ error: heldLine("requirements", "refunds", `${ANSWER_TEXT}/requirements.md`, 3, 3), again: againOf(home.dir, args) });
    });
  });
});

describe("an amended input's receipt", () => {
  test("SHARED_INPUT_AMENDED stands in for the stage's receipt, as a redefined stage's does", () => {
    const basis = (hash: string) => JSON.stringify({ schema: 3, graphContract: "g", projectType: null, inputs: [], outputs: [{ artifact: "requirements", producer: "requirements-analysis", required: true, instanceCount: 1, presentCount: 1, structureHash: hash, contentHash: hash }] });
    const block = (event: string, at: string, value: string) =>
      `## ${event}\n**Timestamp**: ${at}\n**Event**: ${event}\n**Stage**: requirements-analysis\n**Validation Basis**: ${value}\n\n---\n`;
    const audit = "# AI-DLC Audit Log\n\n" +
      "## WORKFLOW_STARTED\n**Timestamp**: 2026-10-18T00:00:00Z\n**Event**: WORKFLOW_STARTED\n\n---\n" +
      block("STAGE_COMPLETED", "2026-10-18T01:00:00Z", basis("a")) +
      block("SHARED_INPUT_AMENDED", "2026-10-18T02:00:00Z", basis("b"));
    expect(latestCompletionBasesFromAudit(audit).get("requirements-analysis")?.outputs[0].contentHash).toBe("b");
  });
});

// The lead's 08:19Z rule (RFC #2410: every team using the changed input hears
// it once; a team whose Unit does not take part in the changed contract is not
// using it): a change to the contract summary goes to the Units party to the
// contract it touches, read from the summary's own Contracts table.
describe("who hears a change to the contract summary", () => {
  const CONTRACTS = "inception/contract-design/contract-summary.md";
  const UNITS = "# Unit dependencies\n\n```yaml\nunits:\n" +
    "  - name: refunds\n    kind: service\n    repos: [checkout-api]\n    depends_on: []\n" +
    "  - name: checkout-ui\n    kind: ui\n    repos: [checkout-web]\n    depends_on: []\n" +
    "  - name: reporting\n    kind: service\n    repos: [billing]\n    depends_on: []\n```\n";
  const summary = (refundSpec: string, uiSpec: string, rules = "Breaking changes are agreed by both teams.") =>
    "# Contract Summary\n\n## Contracts\n\n| # | Provider Unit | Consumer | Mechanism | Owner |\n| --- | --- | --- | --- | --- |\n" +
    "| 1 | refunds | reporting | REST | refunds |\n| 2 | checkout-ui | refunds | REST | checkout-ui |\n\n" +
    `### Contract 1: refunds to reporting\n\n\`\`\`yaml\n${refundSpec}\n\`\`\`\n\n` +
    `### Contract 2: checkout-ui to refunds\n\n\`\`\`yaml\n${uiSpec}\n\`\`\`\n\n## Contract ownership rules\n\n${rules}\n`;
  // Three teams, one Unit each, all taken; the summary was approved before they took.
  function threeTaken(first = summary("openapi: 3.0.0 # refunds", "openapi: 3.0.0 # ui")) {
    const hosts = { "checkout-api": codeHost("checkout-api"), "checkout-web": codeHost("checkout-web"), billing: codeHost("billing") };
    const home = makeHome({ repos: hosts, dependencies: UNITS });
    const record = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD);
    mkdirSync(join(record, "inception", "contract-design"), { recursive: true });
    writeFileSync(join(record, ...CONTRACTS.split("/")), first);
    expect(run(STATE, ["set-unit-ownership", "team"], home.dir).status).toBe(0);
    git(home.dir, ["add", "-A"]);
    git(home.dir, ["commit", "-q", "-m", "teams"]);
    git(home.dir, ["push", "-q", "origin", "main"]);
    const plan = sharePlan(home);
    for (const [unit, person, team] of [["refunds", "alice", "payments"], ["checkout-ui", "bob", "web"], ["reporting", "dana", "data"]]) {
      const took = takeIn(team, [unit, ...planFrom(plan)], cloneOf(home.remote, person));
      expect(took.status, took.out).toBe(0);
    }
    fetchRecords(home.dir);
    return { home: plan, record };
  }
  const amendments = (home: PlanHome, unit: string) =>
    ((planWordAt(home, unit) as { amendments?: unknown[] } | undefined)?.amendments ?? []).length;
  const approveContracts = (home: { dir: string }) =>
    appendAuditEntry("GATE_APPROVED", { Stage: "contract-design", "User Input": "Approve" }, home.dir);

  test("a change to one contract reaches the Units party to it, and no other team", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), summary("openapi: 3.0.0 # refunds", "openapi: 3.1.0 # ui, with totals"));
    approveContracts(home);
    const step = next(home.dir);
    expect(notices(step).join(" "), JSON.stringify(step).slice(0, 400)).toContain(
      "The contract summary you changed is on the plan now, for refunds and checkout-ui.",
    );
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
  });

  test("a change no contract's heading ties reaches every team using it", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), summary("openapi: 3.0.0 # refunds", "openapi: 3.0.0 # ui", "Breaking changes need a new version."));
    approveContracts(home);
    next(home.dir);
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 1]);
  });

  test("a summary with no Contracts table keeps the per-file rule: every team using it hears", () => {
    const plain = (spec: string) => `# Contract Summary\n\n### checkout-ui to refunds\n\n${spec}\n`;
    const { home, record } = threeTaken(plain("version 1"));
    writeFileSync(join(record, ...CONTRACTS.split("/")), plain("version 2"));
    approveContracts(home);
    next(home.dir);
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 1]);
  });

  // The lead's own change: who hears is read against the text each Unit holds, never the lead's own file, which may
  // already hold the change.
  const withTotals = () => summary("openapi: 3.0.0 # refunds", "openapi: 3.1.0 # ui, with totals");
  // Each summary here is 24 lines long, so the plan's text before the send is too.
  const onBoth = "The contract summary is changed here and on the plan, for refunds and checkout-ui: it has 24 lines, and the one on the plan had 24. Say if you want the one that was there back.";

  test("a contract summary change already in the lead's file still reaches the Units party to the changed contract, and once", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), withTotals());
    leadSays(home.dir, "send my change to the ui contract to the teams");
    const sent = leadsOwnChange(home.dir, "contract-summary.md", "send my change to the ui contract");
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({ changed: true, input: CONTRACTS, notice: onBoth });
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
    // Sent again: the plan and both teams already have it, so nothing is written.
    const rows = amendedRows(home.dir).length;
    leadSays(home.dir, "send it again");
    const again = leadsOwnChange(home.dir, "contract-summary.md", "send it again");
    expect(again.json).toEqual({ changed: false, input: CONTRACTS, notice: "The contract summary is as the plan has it, so there is no change to send." });
    expect(amendedRows(home.dir).length).toBe(rows);
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
  });

  test("after a share put the lead's changed contract summary on the plan, the lead's send reaches the Units party to the changed contract, and no other team, in one line", () => {
    const { home, record } = threeTaken();
    writeFileSync(join(record, ...CONTRACTS.split("/")), withTotals());
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:inputs/${CONTRACTS}`])).toBe(withTotals().trim());
    leadSays(home.dir, "now send that to the teams");
    const sent = leadsOwnChange(home.dir, "contract-summary.md", "now send that to the teams");
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json).toEqual({ changed: true, input: CONTRACTS, notice: onBoth });
    expect([amendments(home, "refunds"), amendments(home, "checkout-ui"), amendments(home, "reporting")]).toEqual([1, 1, 0]);
  });
});

// A change the lead approved is one the lead decided: the plan's write comes
// before the receipt the answer renews, so the plan and a take keep the
// stage's gate time for it, with nothing said as changed.
describe("a team's change the lead approved, on a plan whose Inception has its receipts", () => {
  test("goes on the plan under its stage's gate time; a share after it keeps that, and a take says nothing of a change", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") };
    const lead = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], lead.dir).status).toBe(0);
    const gates = finishInception(lead.dir);
    git(lead.dir, ["add", "-A"]);
    git(lead.dir, ["commit", "-q", "-m", "teams"]);
    git(lead.dir, ["push", "-q", "origin", "main"]);
    const home = sharePlan(lead);
    const alice = cloneOf(home.remote, "alice");
    for (const [name, host] of Object.entries(hosts)) git(alice, ["clone", "-q", host, join(alice, name)]);
    expect(takeIn("payments", ["refunds", ...planFrom(home)], alice).status).toBe(0);
    const intents = join(alice, "aidlc", "spaces", "payments", "intents");
    const record = join(intents, readdirSync(intents).find((name) => name.endsWith("-refunds"))!);
    const theirs = "# Requirements\n\nFR1 refunds, partial amounts too.\n";
    writeFileSync(join(record, ...REQUIREMENTS.split("/")), theirs);
    expect(run(UNIT, ["propose", "--input", "requirements.md", "--person-words", "partial amounts"], alice).status).toBe(0);
    git(home.dir, ["fetch", "-q", "origin"]);
    expect(next(home.dir).ask_type).toBe("unit-amend");
    expect(run(UNIT, ["amend", "refunds", "--input", REQUIREMENTS, "--answer", "approve", "--person-words", "yes"], home.dir).status).toBe(0);
    const planNow = () => JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as
      { inputs: Array<{ path: string; fingerprint: string; approved?: string }>; [key: string]: unknown };
    const amended = planNow().inputs.find((input) => input.path === REQUIREMENTS);
    expect(amended?.approved).toBe(gates["requirements-analysis"]);
    expect("changed_since_approval" in planNow()).toBe(false);
    // The share after it writes the same for that file, and lists nothing as changed.
    const shared = run(UNIT, ["share", "--plan"], home.dir);
    expect(shared.status, shared.out).toBe(0);
    expect(planNow().inputs.find((input) => input.path === REQUIREMENTS)).toEqual(amended);
    expect("changed_since_approval" in planNow()).toBe(false);
    const bob = cloneOf(home.remote, "bob");
    const took = takeIn("web", ["checkout-ui", ...planFrom(home)], bob);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain("from what the lead approved. lead last changed the plan on ");
    const bobIntents = join(bob, "aidlc", "spaces", "web", "intents");
    const taken = readFileSync(join(bobIntents, readdirSync(bobIntents).find((name) => name.endsWith("-checkout-ui"))!, "approved-inputs.md"), "utf-8");
    expect(taken).toContain(`- requirements-analysis approved by the lead ${gates["requirements-analysis"]}`);
    // A stage that only read the changed file keeps its own gate's time.
    expect(taken).toContain(`- units-generation approved by the lead ${gates["units-generation"]}`);
    expect(taken).toContain("These files are the lead's: approved there, read here.");
    expect(taken).toContain(`| ${REQUIREMENTS} | sha256:`);
  });

  // The lead's own change keeps the plan as a team's change the lead approved keeps it: the lead's copy is already
  // edited when they send it, and the stage's gate time stays with it.
  test("the lead's own edit of their copy, sent with no file given, keeps its stage's gate time, a take after it says nothing of a change, and no redo is asked", () => {
    const hosts = { "checkout-api": codeHost("checkout-api"), billing: codeHost("billing"), "checkout-web": codeHost("checkout-web") };
    const lead = makeHome({ repos: hosts });
    expect(run(STATE, ["set-unit-ownership", "team"], lead.dir).status).toBe(0);
    const gates = finishInception(lead.dir);
    git(lead.dir, ["add", "-A"]);
    git(lead.dir, ["commit", "-q", "-m", "teams"]);
    git(lead.dir, ["push", "-q", "origin", "main"]);
    const home = sharePlan(lead);
    const alice = cloneOf(home.remote, "alice");
    for (const [name, host] of Object.entries(hosts)) git(alice, ["clone", "-q", host, join(alice, name)]);
    expect(takeIn("payments", ["refunds", ...planFrom(home)], alice).status).toBe(0);
    fetchRecords(home.dir);
    const homeCopy = join(home.dir, "aidlc", "spaces", "default", "intents", HOME_RECORD, ...REQUIREMENTS.split("/"));
    writeFileSync(homeCopy, "# Requirements\n\nFR1 refunds, by store credit too.\n");
    const words = "I changed the requirements, send them to the teams";
    leadSays(home.dir, words);
    const sent = leadsOwnChange(home.dir, REQUIREMENTS, words);
    expect(sent.status, sent.out).toBe(0);
    expect(sent.json?.notice).toBe("The requirements are changed here and on the plan, for refunds: they have 3 lines, and the ones on the plan had 3. Say if you want the ones that were there back.");
    const planNow = () => JSON.parse(git(home.hosts["checkout-api"], ["show", `${planRefOf(home.id8)}:plan.json`])) as
      { inputs: Array<{ path: string; fingerprint: string; approved?: string }>; [key: string]: unknown };
    const amended = planNow().inputs.find((input) => input.path === REQUIREMENTS);
    expect(amended?.approved).toBe(gates["requirements-analysis"]);
    expect("changed_since_approval" in planNow()).toBe(false);
    // The share after it writes the same for that file, and lists nothing as changed.
    expect(run(UNIT, ["share", "--plan"], home.dir).status).toBe(0);
    expect(planNow().inputs.find((input) => input.path === REQUIREMENTS)).toEqual(amended);
    expect("changed_since_approval" in planNow()).toBe(false);
    const bob = cloneOf(home.remote, "bob");
    const took = takeIn("web", ["checkout-ui", ...planFrom(home)], bob);
    expect(took.status, took.out).toBe(0);
    expect(String(took.json?.notice)).toContain("from what the lead approved. lead last changed the plan on ");
    expect(String(took.json?.notice)).not.toContain("as the lead changed");
    const bobIntents = join(bob, "aidlc", "spaces", "web", "intents");
    const taken = readFileSync(join(bobIntents, readdirSync(bobIntents).find((name) => name.endsWith("-checkout-ui"))!, "approved-inputs.md"), "utf-8");
    expect(taken).toContain(`- requirements-analysis approved by the lead ${gates["requirements-analysis"]}`);
    // The lead is not asked to redo Requirements Analysis for the edit they sent.
    expect(JSON.stringify(next(home.dir))).not.toContain("requirements.md changed after Requirements Analysis finished");
  });
});
