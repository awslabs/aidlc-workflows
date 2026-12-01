// covers: subcommand:aidlc-swarm:allow-change, hook:aidlc-plan-approval-guard, subcommand:aidlc-worktree:merge,
// audit:MAIN_CHECKOUT_CHANGE_ALLOWED, audit:CHANGE_ACCEPTED
//
// Under a strict Guard Policy, while the Units are built in parallel, the main
// checkout changes only by their landings. The person asks for another file
// there ("also fix the typo in the README"): the held write names the step,
// `swarm allow-change` records the file with their words, the write goes in,
// and the landing keeps it. A file a listed Unit's plan names stays with that
// Unit, and a strict the team holds in memory keeps the hold and says where.
// When a Unit's landing clashes over that file and the clash is settled by
// keeping the Unit's version alone, the landing's line says their change is
// gone, with the command that shows it and the one that undoes the landing;
// every other settle, and a file whose change is still there, reads as before.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField, boltSlugForUnit, mainCheckoutChangeRunFloor, pendingPersonLines, readAuditShardEvents,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  ISOLATED_GIT_ENV, approvePlan, cleanupCheckpointFixtures, fixture, git, prepare, reviewRevisedSource, swarm, writeUnitSource, wt,
} from "../harness/swarm-checkpoint.ts";
import { AIDLC_SRC, seededStateFile } from "../harness/fixtures.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures);

const SESSION = "main-checkout-asked";
const ASKED = "also fix the typo in the README";
const FIXED = "seed, typo fixed\n";
const LATER = "A change the person asks for in the main checkout can be made once Code Generation is over.";
const LOCKED = "so the main checkout stays as approved while the Units are built. Changing that line there changes it.";
// This chat, as the host names it to a hook and to the commands the agent runs.
const CHAT = { AIDLC_UNATTENDED: "0", AIDLC_SESSION_OVERRIDE: SESSION, AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };

function run(pd: string, file: string, args: string[], input?: unknown, env: NodeJS.ProcessEnv = {}) {
  const r = Bun.spawnSync([process.execPath, join(AIDLC_SRC, file), ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: pd,
    env: { ...ISOLATED_GIT_ENV, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd, ...env },
    stdout: "pipe", stderr: "pipe",
    ...(input === undefined ? {} : { stdin: Buffer.from(JSON.stringify(input)) }),
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

// The person types `prompt` in this chat; the shipped human-turn hook keeps it.
// Returns the id of the message it kept.
function says(pd: string, prompt: string): string {
  const said = run(pd, "tools/aidlc.ts", ["engine", "hook", "record-human-turn"], {
    hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt,
  }, { AIDLC_UNATTENDED: "0" });
  expect(said.code, `${said.out}\n${said.err}`).toBe(0);
  const id = auditBlockField(readAuditShardEvents(pd).filter((row) => row.event === "HUMAN_TURN").at(-1)?.block ?? "", "Message Id");
  expect(id).not.toBeNull();
  return id as string;
}

function guard(pd: string, toolName: string, toolInput: Record<string, unknown>) {
  const r = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts")], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: pd,
    env: { ...testGuardEnvironment(ISOLATED_GIT_ENV, "production"), AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd, ...CHAT },
    stdin: Buffer.from(JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, session_id: SESSION, cwd: pd,
    })),
    stdout: "pipe", stderr: "pipe",
  });
  return { code: r.exitCode, err: r.stderr.toString() };
}

const allowChange = (pd: string, args: string[]) =>
  run(pd, "tools/aidlc-swarm.ts", ["allow-change", ...args, "--project-dir", pd], undefined, CHAT);

function land(pd: string, unit: string, strategy = "squash") {
  return run(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", strategy, "--project-dir", pd,
  ], undefined, CHAT);
}

// alpha and beta are built, checked, reviewed and finalized; nothing has landed.
function built(pd: string): void {
  ["alpha", "beta"].forEach((unit, index) => {
    writeUnitSource(pd, unit, index + 2);
    const checked = swarm(pd, ["check", unit]);
    expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
    reviewRevisedSource(pd, unit);
  });
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
}

// `planned` is a file alpha's approved plan names.
function batchOut(planned: string | null = null): string {
  const pd = fixture(["alpha", "beta"]);
  if (planned !== null) approvePlan(pd, "alpha", planned);
  const prepared = prepare(pd, ["alpha", "beta"]);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  return pd;
}

function lockStrict(pd: string): string {
  const dir = join(pd, "aidlc", "spaces", "default", "memory");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "team.md");
  const existing = existsSync(path) ? readFileSync(path, "utf-8") : "# Team\n";
  writeFileSync(path, existing.includes("## Guard Policy\n")
    ? existing.replace("## Guard Policy\n", "## Guard Policy\n\nMode: strict\n")
    : `${existing.trimEnd()}\n\n## Guard Policy\n\nMode: strict\n`);
  return path;
}

const rows = (pd: string, event: string) => readAuditShardEvents(pd).filter((row) => row.event === event);
const write = (path: string) => ({ file_path: path, content: FIXED });

describe("a change the person asks for in the main checkout while the Units are built in parallel", () => {
  test("the held write names the step, allow-change lets it in with their words, and the landing keeps it", () => {
    const pd = batchOut();
    const asked = says(pd, ASKED);
    const readme = join(pd, "README.md");

    const held = guard(pd, "Write", write(readme));
    expect(held.code).toBe(2);
    expect(held.err).toContain(`If their message ${asked} (sent `);
    expect(held.err).toContain("aidlc-swarm.ts allow-change README.md` with --message <id>");
    expect(held.err).toContain(`Otherwise: ${LATER}`);

    const allowed = allowChange(pd, ["README.md", "--message", asked]);
    expect(allowed.code, `${allowed.out}\n${allowed.err}`).toBe(0);
    expect((JSON.parse(allowed.out) as { notice: string }).notice).toBe(
      `README.md can change during this Code Generation, because you said: "${ASKED}". It is kept.`,
    );
    const lift = rows(pd, "MAIN_CHECKOUT_CHANGE_ALLOWED");
    expect(lift).toHaveLength(1);
    expect(JSON.parse(auditBlockField(lift[0].block, "Paths") ?? "[]")).toEqual(["README.md"]);
    expect(auditBlockField(lift[0].block, "Person Reply")).toBe(ASKED);
    expect(auditBlockField(lift[0].block, "Message Id")).toBe(asked);

    expect(guard(pd, "Write", write(readme)).code).toBe(0);
    expect(guard(pd, "Edit", { file_path: readme, old_string: "seed", new_string: "seed, typo fixed" }).code).toBe(0);
    writeFileSync(readme, FIXED);
    // Another file, and a Unit's own file, still wait for the landings.
    expect(guard(pd, "Write", write(join(pd, "NOTES.md"))).code).toBe(2);
    expect(guard(pd, "Write", write(join(pd, "src", "alpha.ts"))).code).toBe(2);

    built(pd);
    for (const unit of ["alpha", "beta"]) {
      const landed = land(pd, unit);
      expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
      // The lift said it once; the landing says nothing more about it.
      expect(landed.err).not.toContain("You changed");
    }
    expect(readFileSync(readme, "utf-8")).toBe(FIXED);
    const kept = rows(pd, "CHANGE_ACCEPTED").filter((row) => auditBlockField(row.block, "Checkpoint") === "swarm-batch");
    expect(kept).toHaveLength(1);
    expect(auditBlockField(kept[0].block, "Changed")).toBe("README.md");
    expect(auditBlockField(kept[0].block, "Message Id")).toBe(asked);
  });

  test("a change made after the first landing: the next landing names the step, then keeps it", () => {
    const pd = batchOut();
    built(pd);
    const first = land(pd, "alpha");
    expect(first.code, `${first.out}\n${first.err}`).toBe(0);
    const asked = says(pd, ASKED);
    const readme = join(pd, "README.md");
    writeFileSync(readme, FIXED);

    const refused = land(pd, "beta");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("the main checkout source changed after the previous reviewed-source merge (README.md)");
    expect(refused.err).toContain(`If their message ${asked} (sent `);
    expect(refused.err).toContain("aidlc-swarm.ts allow-change README.md` with --message <id>");

    expect(allowChange(pd, ["README.md", "--message", asked]).code).toBe(0);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(readFileSync(readme, "utf-8")).toBe(FIXED);
    const kept = rows(pd, "CHANGE_ACCEPTED").filter((row) => auditBlockField(row.block, "Checkpoint") === "swarm-batch");
    expect(kept.map((row) => auditBlockField(row.block, "Message Id"))).toEqual([asked]);
  });

  test("a strict the team holds in memory keeps the hold and says where, at the write and at the step", () => {
    const pd = batchOut();
    const memory = lockStrict(pd);
    const asked = says(pd, ASKED);
    const held = guard(pd, "Write", write(join(pd, "README.md")));
    expect(held.code).toBe(2);
    expect(held.err).toContain(`Your team set Guard Policy to strict in ${memory} (section: Guard Policy), ${LOCKED}`);
    expect(held.err).not.toContain("allow-change");
    const refused = allowChange(pd, ["README.md", "--message", asked]);
    expect(refused.code).toBe(1);
    expect((JSON.parse(refused.err) as { error: string }).error)
      .toBe(`Your team set Guard Policy to strict in ${memory} (section: Guard Policy), ${LOCKED}`);
    expect(rows(pd, "MAIN_CHECKOUT_CHANGE_ALLOWED")).toHaveLength(0);
  });

  test("the step takes only the person's own message, and a file outside the Units' plans", () => {
    const pd = batchOut("alpha.ts");
    const unproved = allowChange(pd, ["README.md", "--message", "0badc0de"]);
    expect(unproved.code).toBe(1);
    const asked = says(pd, ASKED);
    // A file the plan names is never offered the step.
    const held = guard(pd, "Write", write(join(pd, "src", "alpha.ts")));
    expect(held.code).toBe(2);
    expect(held.err).toContain(LATER);
    expect(held.err).not.toContain("allow-change");
    const planned = allowChange(pd, ["src/alpha.ts", "--message", asked]);
    expect(planned.code).toBe(1);
    expect((JSON.parse(planned.err) as { error: string }).error).toBe(
      "src/alpha.ts is a file the plan for Unit alpha names, so a change to it goes through that Unit: " +
        "Request Changes at its checkpoint, or make it once Code Generation is over.",
    );
    const outside = allowChange(pd, ["../elsewhere.md", "--message", asked]);
    expect(outside.code).toBe(1);
    expect(rows(pd, "MAIN_CHECKOUT_CHANGE_ALLOWED")).toHaveLength(0);
  });

  test("a change allowed before the worktrees are made: prepare does not ask for the plans' approval again", () => {
    const pd = fixture(["alpha", "beta"]);
    const asked = says(pd, ASKED);
    expect(allowChange(pd, ["README.md", "--message", asked]).code).toBe(0);
    writeFileSync(join(pd, "README.md"), FIXED);
    // Worktrees are made from committed source, under every Guard Policy.
    git(pd, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qam", "fix the typo"]);
    const prepared = prepare(pd, ["alpha", "beta"]);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    built(pd);
    for (const unit of ["alpha", "beta"]) {
      const landed = land(pd, unit);
      expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    }
    expect(readFileSync(join(pd, "README.md"), "utf-8")).toBe(FIXED);
  });

  // Seen live on Kiro CLI: the person's change, not committed, stopped prepare,
  // and the agent asked them to commit it before the Units could be built.
  test("a change allowed before the worktrees are made, not committed: prepare goes on and the landings keep it", () => {
    const pd = fixture(["alpha", "beta"]);
    const asked = says(pd, ASKED);
    expect(allowChange(pd, ["README.md", "--message", asked]).code).toBe(0);
    writeFileSync(join(pd, "README.md"), FIXED);
    const prepared = prepare(pd, ["alpha", "beta"]);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    built(pd);
    for (const unit of ["alpha", "beta"]) {
      const landed = land(pd, unit);
      expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    }
    expect(readFileSync(join(pd, "README.md"), "utf-8")).toBe(FIXED);
  });

  // A file the preparing Unit's own plan names reaches its worktree only as
  // committed, approved source: the Unit is never built without the person's change.
  test("a file the preparing Unit's plan names, asked for while another batch was out, still stops its prepare", () => {
    const pd = fixture(["alpha", "beta"]);
    approvePlan(pd, "alpha", "alpha.ts");
    const asked = says(pd, ASKED);
    // Recorded while no Unit being built named it (an earlier batch's request).
    appendAuditEntry("MAIN_CHECKOUT_CHANGE_ALLOWED", {
      Stage: "code-generation", "Run floor": mainCheckoutChangeRunFloor(pd), Paths: JSON.stringify(["src/alpha.ts"]),
      "Message Id": asked,
    }, pd);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
    const prepared = prepare(pd, ["alpha", "beta"]);
    expect(prepared.code).not.toBe(0);
    expect(`${prepared.out}\n${prepared.err}`).toMatch(/Parent source has changed since Plan Approval|some changes in your project aren't committed/);
    expect(existsSync(wt(pd, "alpha"))).toBe(false);
  });

  // A request recorded while another batch was out does not reach a file a Unit being built now names in its plan.
  test("a file a listed Unit's plan names, asked for while another batch was out, still waits for that Unit", () => {
    const pd = fixture(["alpha", "beta"]);
    approvePlan(pd, "alpha", "alpha.ts");
    const asked = says(pd, ASKED);
    appendAuditEntry("MAIN_CHECKOUT_CHANGE_ALLOWED", {
      Stage: "code-generation", "Run floor": mainCheckoutChangeRunFloor(pd), Paths: JSON.stringify(["src/alpha.ts"]),
      "Message Id": asked,
    }, pd);
    const prepared = prepare(pd, ["alpha", "beta"]);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    const held = guard(pd, "Write", write(join(pd, "src", "alpha.ts")));
    expect(held.code).toBe(2);
    expect(held.err).toContain(LATER);
    expect(held.err).not.toContain("allow-change");
  });

  test("with no message from the person on record, the held write says when the change can be made", () => {
    const pd = batchOut();
    const held = guard(pd, "Write", write(join(pd, "README.md")));
    expect(held.code).toBe(2);
    expect(held.err).toContain(LATER);
    expect(held.err).not.toContain("allow-change");
  });
});

describe("a landing clash over a file the person asked to change, settled by hand", () => {
  const commit = (pd: string, paths: string[], message: string) => {
    git(pd, ["add", "--", ...paths]);
    git(pd, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qm", message]);
  };
  // The person chose Continue automatically: the state says so and their grant is the latest on record.
  const continueAutomatically = (pd: string) => {
    const path = seededStateFile(pd);
    writeFileSync(path, readFileSync(path, "utf-8").replace(
      "- **Construction Autonomy Mode**: gated", "- **Construction Autonomy Mode**: autonomous",
    ));
    appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, pd);
  };
  const noticesOf = (run: { out: string }) => (JSON.parse(run.out) as { notices?: string[] }).notices ?? [];
  const shaOf = (run: { out: string }) => (JSON.parse(run.out) as { commit_sha: string }).commit_sha.slice(0, 12);
  const theirs = (pd: string, paths: string[]) => {
    git(pd, ["checkout", "--theirs", "--", ...paths]);
    git(pd, ["add", "--", ...paths]);
  };

  // alpha's reviewed source also writes `files` (its plan names none of them);
  // while it is built the person asks for their change to them and makes it.
  // Its landing stops on their change until it is committed, then clashes.
  function clashedOverAsked(files: Record<string, string>, unitFiles: Record<string, string | null>, granted = false): string {
    const pd = batchOut();
    const asked = says(pd, ASKED);
    expect(allowChange(pd, [...Object.keys(files), "--message", asked]).code).toBe(0);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(pd, path), content);
    writeUnitSource(pd, "alpha", 2);
    for (const [path, content] of Object.entries(unitFiles)) {
      if (content === null) git(wt(pd, "alpha"), ["rm", "-q", "--", path]);
      else writeFileSync(join(wt(pd, "alpha"), path), content);
    }
    expect(swarm(pd, ["check", "alpha"]).code).toBe(0);
    reviewRevisedSource(pd, "alpha", ["src/alpha.ts", ...Object.keys(unitFiles)]);
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    if (granted) continueAutomatically(pd);
    expect(land(pd, "alpha").err).toContain("so git did not start it");
    commit(pd, Object.keys(files), "the change the person asked for");
    const clash = land(pd, "alpha");
    expect(clash.code, `${clash.out}\n${clash.err}`).toBe(1);
    expect((JSON.parse(clash.out) as { status: string }).status).toBe("conflict");
    return pd;
  }

  test("kept as the Unit's version alone, the landing says their change is gone, and the way to see and undo it", () => {
    const pd = clashedOverAsked({ "README.md": FIXED }, { "README.md": "seed, alpha docs\n" });
    theirs(pd, ["README.md"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(noticesOf(landed)).toEqual([
      "Landed Unit alpha with README.md settled by hand against what was already on main. " +
        "Only alpha's version of README.md was kept, so the change you asked for there is gone. " +
        `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
    // The way back is real: the commit shows their line going, and reverting it puts it back.
    expect(git(pd, ["show", sha, "--", "README.md"])).toContain("-seed, typo fixed");
    git(pd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "revert", "--no-edit", sha]);
    expect(readFileSync(join(pd, "README.md"), "utf-8")).toBe(FIXED);
    // The same merge again only cleans up, and says nothing.
    const again = land(pd, "alpha");
    expect(again.code, `${again.out}\n${again.err}`).toBe(0);
    expect(noticesOf(again)).toEqual([]);
  });

  test("under Continue automatically it waits for their next reply, and the way back is said once", () => {
    const pd = clashedOverAsked({ "README.md": FIXED }, { "README.md": "seed, alpha docs\n" }, true);
    theirs(pd, ["README.md"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(noticesOf(landed)).toEqual([]);
    expect(pendingPersonLines(pd, SESSION).lines).toEqual([
      "Landed Unit alpha with README.md settled by hand against what was already on main. " +
        "Only alpha's version of README.md was kept, so the change you asked for there is gone. " +
        `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });

  test("two files: one line names both, and one git show shows them", () => {
    const pd = clashedOverAsked(
      { "README.md": FIXED, "NOTES.md": "the person's notes\n" },
      { "README.md": "seed, alpha docs\n", "NOTES.md": "alpha's notes\n" },
    );
    theirs(pd, ["NOTES.md", "README.md"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(noticesOf(landed)).toEqual([
      "Landed Unit alpha with 2 files settled by hand against what was already on main: NOTES.md, README.md. " +
        "Only alpha's version of NOTES.md and README.md was kept, so the changes you asked for there are gone. " +
        `\`git show ${sha} -- NOTES.md README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });

  test("three files, under Continue automatically: the names joined as the landing's other lines join them", () => {
    const pd = clashedOverAsked(
      { "README.md": FIXED, "NOTES.md": "the person's notes\n", "TODO.md": "the person's list\n" },
      { "README.md": "seed, alpha docs\n", "NOTES.md": "alpha's notes\n", "TODO.md": "alpha's list\n" },
      true,
    );
    theirs(pd, ["NOTES.md", "README.md", "TODO.md"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(pendingPersonLines(pd, SESSION).lines).toEqual([
      "Landed Unit alpha with 3 files settled by hand against what was already on main: NOTES.md, README.md, TODO.md. " +
        "Only alpha's version of NOTES.md, README.md and TODO.md was kept, so the changes you asked for there are gone. " +
        `\`git show ${sha} -- NOTES.md README.md TODO.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });

  // The person's change was committed after the Units started and kept by
  // alpha's landing; beta's landing clashes with it and keeps beta's version.
  test("a change an earlier landing kept, dropped by a later one: that landing says it", () => {
    const pd = batchOut();
    const asked = says(pd, ASKED);
    expect(allowChange(pd, ["README.md", "--message", asked]).code).toBe(0);
    writeFileSync(join(pd, "README.md"), FIXED);
    commit(pd, ["README.md"], "the change the person asked for");
    writeUnitSource(pd, "alpha", 2);
    writeUnitSource(pd, "beta", 3);
    writeFileSync(join(wt(pd, "beta"), "README.md"), "seed, beta docs\n");
    for (const [unit, writes] of [["alpha", ["src/alpha.ts"]], ["beta", ["src/beta.ts", "README.md"]]] as const) {
      expect(swarm(pd, ["check", unit]).code).toBe(0);
      reviewRevisedSource(pd, unit, [...writes]);
    }
    expect(swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]).code).toBe(0);
    expect(land(pd, "alpha").code).toBe(0);
    expect(land(pd, "beta").code).toBe(1);
    theirs(pd, ["README.md"]);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(noticesOf(landed)).toEqual([
      "Landed Unit beta with README.md settled by hand against what was already on main. " +
        "Only beta's version of README.md was kept, so the change you asked for there is gone. " +
        `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });

  // Asked for and committed before the worktrees were made, so both Units start
  // from it: beta's version that is kept still holds it.
  test("a change still in the Unit's version that is kept: the line reads as before", () => {
    const pd = fixture(["alpha", "beta"]);
    const asked = says(pd, ASKED);
    expect(allowChange(pd, ["README.md", "--message", asked]).code).toBe(0);
    writeFileSync(join(pd, "README.md"), FIXED);
    commit(pd, ["README.md"], "the change the person asked for");
    expect(prepare(pd, ["alpha", "beta"]).code).toBe(0);
    ["alpha", "beta"].forEach((unit, index) => {
      writeUnitSource(pd, unit, index + 2);
      writeFileSync(join(wt(pd, unit), "README.md"), `${FIXED}${unit} docs\n`);
      expect(swarm(pd, ["check", unit]).code).toBe(0);
      reviewRevisedSource(pd, unit, [`src/${unit}.ts`, "README.md"]);
    });
    expect(swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]).code).toBe(0);
    expect(land(pd, "alpha").code).toBe(0);
    expect(land(pd, "beta").code).toBe(1);
    theirs(pd, ["README.md"]);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(readFileSync(join(pd, "README.md"), "utf-8")).toBe(`${FIXED}beta docs\n`);
    expect(noticesOf(landed)).toEqual(["Landed Unit beta with README.md settled by hand against what was already on main."]);
  });

  test("kept as main had it: the line reads as before", () => {
    const pd = clashedOverAsked({ "README.md": FIXED }, { "README.md": "seed, alpha docs\n" });
    git(pd, ["checkout", "--ours", "--", "README.md"]);
    git(pd, ["add", "README.md"]);
    const ours = land(pd, "alpha");
    expect(ours.code, `${ours.out}\n${ours.err}`).toBe(0);
    expect(noticesOf(ours)).toEqual(["Landed Unit alpha with README.md settled by hand against what was already on main."]);
  });

  test("one of two files kept as the Unit's version alone, the other combined: the line says only that one is gone", () => {
    const pd = clashedOverAsked(
      { "README.md": FIXED, "NOTES.md": "the person's notes\n" },
      { "README.md": "seed, alpha docs\n", "NOTES.md": "alpha's notes\n" },
    );
    theirs(pd, ["README.md"]);
    writeFileSync(join(pd, "NOTES.md"), "the person's notes\nalpha's notes\n");
    git(pd, ["add", "NOTES.md"]);
    const mixed = land(pd, "alpha");
    expect(mixed.code, `${mixed.out}\n${mixed.err}`).toBe(0);
    const sha = shaOf(mixed);
    expect(noticesOf(mixed)).toEqual([
      "Landed Unit alpha with 2 files settled by hand against what was already on main: NOTES.md, README.md. " +
        "Only alpha's version of README.md was kept, so the change you asked for there is gone. " +
        `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });

  test("a file the Unit removed, removed in the landing too: the line reads as before", () => {
    const pd = clashedOverAsked({ "README.md": FIXED }, { "README.md": null });
    git(pd, ["rm", "-q", "--", "README.md"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(existsSync(join(pd, "README.md"))).toBe(false);
    expect(noticesOf(landed)).toEqual(["Landed Unit alpha with README.md settled by hand against what was already on main."]);
  });

  test("the person's pre-commit hook rewrote the file as it landed: the line reads as before", () => {
    const pd = clashedOverAsked({ "README.md": FIXED }, { "README.md": "seed, alpha docs\n" });
    const hook = join(pd, ".git", "hooks", "pre-commit");
    mkdirSync(join(pd, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nprintf 'reviewed\\n' >> README.md && git add README.md\n");
    chmodSync(hook, 0o755);
    theirs(pd, ["README.md"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(readFileSync(join(pd, "README.md"), "utf-8")).toBe("seed, alpha docs\nreviewed\n");
    expect(noticesOf(landed).join("\n")).not.toContain("was kept, so");
    expect(noticesOf(landed)).toContain("Landed Unit alpha with README.md settled by hand against what was already on main.");
  });

  test("landed as a merge commit: the line reads as before", () => {
    const pd = clashedOverAsked({ "README.md": FIXED }, { "README.md": "seed, alpha docs\n" }, true);
    // The squash dropped as the clash says, the same landing made as a merge commit.
    git(pd, ["reset", "--merge"]);
    expect(land(pd, "alpha", "merge").code).toBe(1);
    theirs(pd, ["README.md"]);
    const landed = land(pd, "alpha", "merge");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(pendingPersonLines(pd, SESSION).lines).toEqual([
      "Landed Unit alpha with README.md settled by hand against what was already on main. " +
        `\`git show ${sha} -- README.md\` shows how, and \`git revert -m 1 ${sha}\` undoes the landing.`,
    ]);
  });

  // A guard: it reads the same before and after the landing says a change is gone.
  test("more such files than a line names: the line reads as before", () => {
    const names = Array.from({ length: 21 }, (_, index) => `doc${String(index + 1).padStart(2, "0")}.md`);
    const pd = clashedOverAsked(
      Object.fromEntries(names.map((name) => [name, `the person's ${name}\n`])),
      Object.fromEntries(names.map((name) => [name, `alpha's ${name}\n`])),
    );
    theirs(pd, names);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(noticesOf(landed)).toEqual([
      `Landed Unit alpha with 21 files settled by hand against what was already on main: ${names.slice(0, 20).join(", ")} +1 more.`,
    ]);
  });
});
