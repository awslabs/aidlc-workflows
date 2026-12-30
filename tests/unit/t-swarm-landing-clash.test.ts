// covers: subcommand:aidlc-worktree:merge, hook:aidlc-plan-approval-guard, audit:SWARM_SOURCE_MERGED
//
// Two parallel Units wrote one file. The first lands; the second's landing
// clashes, and git leaves it staged in the person's main checkout. The landing
// says how git left each file and names the way on, the agent may
// combine exactly those files there while the batch is out, the same merge
// says the clash again until they are combined, and then it lands and the
// batch goes on. Nothing else in the main checkout opens up. In a workspace of
// several repositories the same holds in the Unit's own repository. A landing
// the person's pre-commit hook refused is fixed the same way: the agent may
// write the files it staged there, and the same merge lands it. A landing that git
// does not start because a file it changes holds changes not committed in the
// main checkout (an AI-DLC update to .gitignore) names the file and the step.
// A change of the person's own that the landing keeps (Guard Policy off) is said
// once the Unit has landed: not by a landing git did not start or that clashed,
// and once by the same merge when it then lands, a later landing naming the
// files as the first one does. Settled by keeping the Unit's version alone, the
// landing says that change is gone instead, with the way to see it and undo the
// landing. A Unit with nothing to change
// lands with no commit and the batch goes on; settled by hand to what main
// already has, it names no commit to undo. Under relaxed or off the batch's
// checkpoint then records the files a landing settled by hand as kept without
// saying them again: the landing's own line said them.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendAuditEntry } from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import {
  auditBlockField, boltSlugForUnit, currentSwarmSourceMergeChain, mainCheckoutChangeRunFloor, pendingPersonLines,
  readAuditShardEvents, workspaceSourceFingerprint, workspaceSourceListing, writeBaselineSourceSnapshot,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { sessionRecordPath } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import {
  CHECK, ISOLATED_GIT_ENV, STAGE, cleanupCheckpointFixtures, fixture, git, nextDirective, prepare, reviewRevisedSource,
  runCheckpointTool, swarm, wt, writeUnitSource,
} from "../harness/swarm-checkpoint.ts";
import { AIDLC_SRC, runOrchestrateNext, seededStateFile } from "../harness/fixtures.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures);

type Clash = { status: string; conflict_files: string[]; detail: string; next: string };

function land(pd: string, unit: string, target = "main") {
  return runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(unit), "--target", target, "--strategy", "squash", "--project-dir", pd,
  ]);
}

// The chat the agent runs the landing in, as the host names it.
const CHAT = "landing-reply";
const inChat = (pd: string) => ({
  ...ISOLATED_GIT_ENV, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd,
  AIDLC_SESSION_OVERRIDE: CHAT, AIDLC_SESSION_OVERRIDE_SOURCE: "payload",
});

function landInChat(pd: string, unit: string, strategy = "squash") {
  const r = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc-worktree.ts"),
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", strategy, "--project-dir", pd,
  ], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, env: inChat(pd), stdout: "pipe", stderr: "pipe",
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

// The person chose Continue automatically: the state says so and their grant is the latest on record.
function continueAutomatically(pd: string): void {
  const path = seededStateFile(pd);
  writeFileSync(path, readFileSync(path, "utf-8").replace(
    "- **Construction Autonomy Mode**: gated", "- **Construction Autonomy Mode**: autonomous",
  ));
  appendAuditEntry("AUTONOMY_MODE_SET", { Mode: "autonomous" }, pd);
}

// The person writes: the prompt hook marks their turn.
function personWrites(pd: string, prompt: string): void {
  const human = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, env: inChat(pd), stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: CHAT, prompt })),
  });
  expect(human.exitCode, human.stderr.toString()).toBe(0);
}

// The reply the person reads: they ask to stop, and the park answers them.
function parkReply(pd: string): Record<string, unknown> {
  personWrites(pd, "stop here for today please, park the work");
  const park = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"),
    "park", "--person-asked", "--project-dir", pd,
  ], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, env: inChat(pd), stdout: "pipe", stderr: "pipe",
  });
  expect(park.exitCode, `${park.stdout}\n${park.stderr}`).toBe(0);
  return JSON.parse(park.stdout.toString().trim()) as Record<string, unknown>;
}

const noticesOf = (step: Record<string, unknown>): string[] =>
  Array.isArray(step.change_notices) ? step.change_notices.map(String) : [];

// alpha and beta each build their own file and write one shared file; alpha lands.
function clashed(
  shared = "src/shared.ts",
  target = "main",
  change = (_unit: string, path: string, value: number) => writeFileSync(path, `export const shared = ${value};\n`),
  repo: string | null = null,
  granted = false,
): string {
  const pd = fixture(["alpha", "beta"], undefined, false, repo);
  if (target !== "main") git(repo === null ? pd : join(pd, repo), ["branch", "-m", "main", target]);
  const prepared = swarm(pd, ["prepare", "--batch", "1", "--units", "alpha,beta", "--base", target]);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  ["alpha", "beta"].forEach((unit, index) => {
    writeUnitSource(pd, unit, index + 2);
    change(unit, join(wt(pd, unit), shared), index + 2);
    // The records stay at the workspace roof: the worker writes the stage's documents in its worktree.
    if (repo !== null) {
      cpSync(codeGenerationRecordDir(pd, unit), codeGenerationRecordDir(wt(pd, unit), unit), { recursive: true, force: false });
    }
    const checked = swarm(pd, ["check", unit]);
    expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
    reviewRevisedSource(pd, unit, [...new Set([`src/${unit}.ts`, shared])]);
  });
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
  if (granted) continueAutomatically(pd);
  const first = granted ? landInChat(pd, "alpha") : land(pd, "alpha", target);
  expect(first.code, `${first.out}\n${first.err}`).toBe(0);
  return pd;
}

function guard(pd: string, toolName: string, toolInput: Record<string, unknown>) {
  const r = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "hooks", "aidlc-plan-approval-guard.ts")], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: pd,
    env: {
      ...testGuardEnvironment(ISOLATED_GIT_ENV, "production"),
      AIDLC_UNATTENDED: "0", AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd,
    },
    stdin: Buffer.from(JSON.stringify({
      hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, session_id: "landing-clash", cwd: pd,
    })),
    stdout: "pipe", stderr: "pipe",
  });
  return { code: r.exitCode, err: r.stderr.toString() };
}

const write = (path: string) => ({ file_path: path, content: "export const shared = 2;\nexport const sharedBeta = 3;\n" });
const COMBINED = "export const shared = 2;\nexport const sharedBeta = 3;\n";
const unmerged = (pd: string) => git(pd, ["diff", "--name-only", "-z", "--diff-filter=U"]).replace(/\0/g, "\n").trim();

describe("a parallel landing that clashes with a Unit already landed", () => {
  test("the clash says it is staged in the main checkout, names the file, and names the way on", () => {
    const pd = clashed();
    const r = land(pd, "beta");
    expect(r.code).toBe(1);
    const clash = JSON.parse(r.out) as Clash;
    expect(clash).toMatchObject({ status: "conflict", conflict_files: ["src/shared.ts"] });
    expect(clash.detail).toContain("Unit beta's landing clashes with what is already on main");
    expect(clash.detail).toContain("src/shared.ts (added on both sides)");
    expect(clash.detail).toContain(pd);
    expect(clash.detail).not.toContain("in worktree");
    expect(clash.next).toContain("`git add`");
    expect(clash.next).toContain("run this same merge again");
    expect(clash.next).toContain("`git reset --merge`");
    expect(unmerged(pd)).toBe("src/shared.ts");
  });

  test("the agent may write the clashing file in the main checkout while the batch is out, and nothing else there", () => {
    const pd = clashed();
    expect(land(pd, "beta").code).toBe(1);
    const shared = join(pd, "src", "shared.ts");
    expect(guard(pd, "Write", write(shared)).code).toBe(0);
    expect(guard(pd, "Edit", { file_path: shared, old_string: "<<<<<<< HEAD\n", new_string: "" }).code).toBe(0);
    // beta's own file is staged in the same landing but merged cleanly; alpha's landed file is not beta's.
    const staged = guard(pd, "Write", write(join(pd, "src", "beta.ts")));
    expect(staged.code).toBe(2);
    expect(staged.err).toContain("the main checkout changes only by their landings");
    expect(guard(pd, "Write", write(join(pd, "src", "alpha.ts"))).code).toBe(2);
    // Once the landing is dropped there is nothing to combine.
    git(pd, ["reset", "--merge"]);
    expect(guard(pd, "Write", write(shared)).code).toBe(2);
  });

  test("the same merge run again before the file is combined says the same clash", () => {
    const pd = clashed();
    expect(land(pd, "beta").code).toBe(1);
    const again = land(pd, "beta");
    expect(again.code, `${again.out}\n${again.err}`).toBe(1);
    expect(JSON.parse(again.out) as Clash).toMatchObject({ status: "conflict", conflict_files: ["src/shared.ts"] });
    expect(unmerged(pd)).toBe("src/shared.ts");
  });

  test("combined and added, the same merge lands it and the batch goes on", () => {
    const pd = clashed();
    expect(land(pd, "beta").code).toBe(1);
    writeFileSync(join(pd, "src", "shared.ts"), COMBINED);
    git(pd, ["add", "src/shared.ts"]);
    // A second look at its own combination after `git add` is still the agent's to write.
    expect(guard(pd, "Write", write(join(pd, "src", "shared.ts"))).code).toBe(0);
    // Nothing is unmerged now, but beta's cleanly merged file is still not the clash's: it waits.
    expect(guard(pd, "Write", write(join(pd, "src", "beta.ts"))).code).toBe(2);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect((JSON.parse(landed.out) as { notices?: string[] }).notices)
      .toEqual(["Landed Unit beta with src/shared.ts settled by hand against what was already on main."]);
    expect(readFileSync(join(pd, "src", "shared.ts"), "utf-8")).toBe(COMBINED);
    expect(unmerged(pd)).toBe("");
    const rows = readAuditShardEvents(pd).filter((row) => row.event === "SWARM_SOURCE_MERGED");
    expect(rows.map((row) => auditBlockField(row.block, "Unit name"))).toEqual(["alpha", "beta"]);
    expect(auditBlockField(rows[1].block, "Landed changes")).toBe("src/shared.ts");
    // The landing is done: the main checkout's files wait for the batch again.
    expect(guard(pd, "Write", write(join(pd, "src", "shared.ts"))).code).toBe(2);
    expect((nextDirective(pd) as { kind: string }).kind).toBe("run-stage");
  });

  test("a file one Unit deleted and the other changed: the clash says so, and `git rm` keeps the deletion", () => {
    // alpha's plan removes its module; beta's changes it, and its own file too.
    const pd = clashed("src/alpha.ts", "main", (unit, path) =>
      unit === "alpha" ? rmSync(path) : writeFileSync(path, "export const alpha = 3;\n"));
    const clash = JSON.parse(land(pd, "beta").out) as Clash;
    expect(clash).toMatchObject({ status: "conflict", conflict_files: ["src/alpha.ts"] });
    expect(clash.detail).toContain("git could not merge src/alpha.ts (deleted on main, changed by Unit beta)");
    expect(clash.detail).not.toContain("conflict markers");
    expect(clash.next).toContain("`git rm`");
    git(pd, ["rm", "-q", "src/alpha.ts"]);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect((JSON.parse(landed.out) as { notices?: string[] }).notices)
      .toEqual(["Landed Unit beta with src/alpha.ts settled by hand against what was already on main."]);
    expect(existsSync(join(pd, "src", "alpha.ts"))).toBe(false);
    expect(readFileSync(join(pd, "src", "beta.ts"), "utf-8")).toBe("export const beta = 3;\n");
    const rows = readAuditShardEvents(pd).filter((row) => row.event === "SWARM_SOURCE_MERGED");
    expect(auditBlockField(rows[1].block, "Landed changes")).toContain("src/alpha.ts");
  });

  test("a file whose name is not plain ASCII: the clash names it as it is, and the agent may write it", () => {
    const file = "src/sh\u00e9.ts";
    const pd = clashed(file);
    const clash = JSON.parse(land(pd, "beta").out) as Clash;
    expect(clash).toMatchObject({ status: "conflict", conflict_files: [file] });
    expect(clash.detail).toContain(file);
    expect(guard(pd, "Write", write(join(pd, file))).code).toBe(0);
  });

  test("a landing on another branch names that branch", () => {
    const pd = clashed("src/shared.ts", "trunk");
    const clash = JSON.parse(land(pd, "beta", "trunk").out) as Clash;
    expect(clash.detail).toContain("what is already on trunk");
    expect(clash.detail).not.toContain(" on main");
  });

  test("a clash in a merge the person started is not AI-DLC's landing: writing there still waits for the batch", () => {
    const pd = clashed();
    git(pd, ["checkout", "-q", "-b", "side", "HEAD~1"]);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
    git(pd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qam", "side"]);
    git(pd, ["checkout", "-q", "main"]);
    const merged = Bun.spawnSync(["git", "merge", "--no-commit", "side"], { cwd: pd, env: ISOLATED_GIT_ENV, stdout: "pipe", stderr: "pipe" });
    expect(merged.exitCode).not.toBe(0);
    expect(unmerged(pd)).toBe("src/alpha.ts");
    expect(guard(pd, "Write", write(join(pd, "src", "alpha.ts"))).code).toBe(2);
  });
});

describe("a parallel landing the person's git hook refused", () => {
  const LOGGED = "export const alpha = 2;\nconsole.log('debug');\n";
  const FIXED = "export const alpha = 2;\n";

  function refuseConsoleLog(pd: string): void {
    const dir = join(pd, ".git", "hooks");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "pre-commit");
    writeFileSync(path, [
      "#!/bin/sh",
      "if git diff --cached -- src/alpha.ts | grep -q 'console.log'; then",
      "  echo 'lint: src/alpha.ts has a console.log' >&2",
      "  exit 1",
      "fi",
      "",
    ].join("\n"));
    chmodSync(path, 0o755);
  }

  test("a landing the person's pre-commit hook refused: the staged file it names is the agent's to fix in the main checkout, and nothing else there", () => {
    const pd = fixture(["alpha"]);
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    writeFileSync(join(wt(pd, "alpha"), "src", "alpha.ts"), LOGGED);
    const checked = swarm(pd, ["check", "alpha"]);
    expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
    reviewRevisedSource(pd, "alpha");
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    refuseConsoleLog(pd);
    const refused = land(pd, "alpha");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.out)).toMatchObject({ status: "commit-refused", staged: ["src/alpha.ts"] });
    expect(unmerged(pd)).toBe("");
    const alpha = join(pd, "src", "alpha.ts");
    expect(guard(pd, "Edit", { file_path: alpha, old_string: "console.log('debug');\n", new_string: "" }).code).toBe(0);
    expect(guard(pd, "Write", { file_path: alpha, content: FIXED }).code).toBe(0);
    // A file the landing did not stage still waits for the batch.
    expect(guard(pd, "Write", { file_path: join(pd, "README.md"), content: "seed, fixed\n" }).code).toBe(2);
    // Dropped, the landing has nothing to fix; staged again, the hook refuses it again.
    git(pd, ["reset", "--merge"]);
    expect(guard(pd, "Write", { file_path: alpha, content: FIXED }).code).toBe(2);
    expect((JSON.parse(land(pd, "alpha").out) as { status: string }).status).toBe("commit-refused");
    writeFileSync(alpha, FIXED);
    git(pd, ["add", "src/alpha.ts"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect((JSON.parse(landed.out) as { notices?: string[] }).notices)
      .toEqual(["Landed Unit alpha with 1 file changed since your hook refused it: src/alpha.ts."]);
    expect(readFileSync(alpha, "utf-8")).toBe(FIXED);
    // The landing is done: the main checkout's files wait for the batch again.
    expect(guard(pd, "Write", { file_path: alpha, content: FIXED }).code).toBe(2);
  });
});

describe("a parallel landing over changes not committed in the main checkout", () => {
  // Claude Code installed: .gitignore is AI-DLC's root integration, and an update the
  // person took left a new line in it, not committed. The Unit's own source adds one too.
  test("the landing names the file and the step, and changes nothing", () => {
    const pd = fixture(["alpha"]);
    const data = join(pd, ".claude", "tools", "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "harness.json"), JSON.stringify({ harnessDir: ".claude" }));
    writeFileSync(join(data, "aidlc-projection.json"), JSON.stringify({ rootIntegrations: [{ path: ".gitignore", policy: "managed-block" }] }));
    git(pd, ["add", "-A"]);
    git(pd, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qm", "install AI-DLC"]);
    appendAuditEntry("STAGE_STARTED", { Stage: STAGE, "Source Baseline": writeBaselineSourceSnapshot(pd, STAGE, workspaceSourceListing(pd)!) }, pd);
    const prepared = prepare(pd, ["alpha"]);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    writeUnitSource(pd, "alpha", 2);
    const ignore = join(wt(pd, "alpha"), ".gitignore");
    writeFileSync(ignore, `${readFileSync(ignore, "utf-8")}dist/\n`);
    expect(swarm(pd, ["check", "alpha"]).code).toBe(0);
    reviewRevisedSource(pd, "alpha", ["src/alpha.ts", ".gitignore"]);
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    const update = `${readFileSync(join(pd, ".gitignore"), "utf-8")}aidlc/.aidlc-engine/active-memory/\n`;
    writeFileSync(join(pd, ".gitignore"), update);
    const head = git(pd, ["rev-parse", "HEAD"]);

    const r = land(pd, "alpha");
    expect(r.code).toBe(1);
    const said = (JSON.parse(r.err) as { error: string }).error;
    expect(said).toContain("Unit alpha's landing changes .gitignore, which has changes not committed in");
    expect(said).toContain("nothing in the checkout changed");
    expect(said).toContain("Commit those changes");
    expect(said).toContain("then run this same merge again");
    expect(said).not.toContain("Please commit your changes or stash them");
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(readFileSync(join(pd, ".gitignore"), "utf-8")).toBe(update);
    expect(existsSync(join(pd, ".git", "SQUASH_MSG"))).toBe(false);
  });
});

// Under Continue automatically the agent approves the batch itself and goes on,
// so the landing's settled-by-hand line, with its commit and the way back, is
// kept for the reply the person reads, said once, and the merge's own output no
// longer carries it; a gated run reads as before.
describe("under Continue automatically, a landing settled by hand is said in the person's next reply", () => {
  // beta clashes with alpha in the main checkout; the agent combines both sides and runs the same merge again.
  function settled(pd: string, strategy = "squash") {
    expect(landInChat(pd, "beta", strategy).code).toBe(1);
    writeFileSync(join(pd, "src", "shared.ts"), COMBINED);
    git(pd, ["add", "src/shared.ts"]);
    const landed = landInChat(pd, "beta", strategy);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    return { err: landed.err, out: JSON.parse(landed.out) as { commit_sha: string; notices?: string[] } };
  }
  const line = (sha: string, revert = `git revert ${sha}`) =>
    "Landed Unit beta with src/shared.ts settled by hand against what was already on main. " +
    `\`git show ${sha} -- src/shared.ts\` shows how, and \`${revert}\` undoes the landing.`;

  test("the line names the files, the landing commit and the way back, and rides each step until the person writes", () => {
    const pd = clashed("src/shared.ts", "main", undefined, null, true);
    // Guard Policy off, as in the run: the batch with its hand-combined file is approved as it is.
    const statePath = seededStateFile(pd);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, "- **Guard Policy**: off (set by you)"));
    // alpha landed with nothing settled by hand: nothing waits for the reply.
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([]);
    const { err, out } = settled(pd);
    const sha = out.commit_sha.slice(0, 12);
    // The merge does not say it itself: the engine carries it.
    expect(out.notices ?? []).toEqual([]);
    expect(err).not.toContain("settled by hand");
    // Each step the agent speaks from carries it once, with the order to say it before the person replies, so
    // the step it stops on carries it however long the turn runs.
    const next = () => runOrchestrateNext(join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"), pd, [], { cwd: pd, env: inChat(pd) });
    const carries = (step: ReturnType<typeof next>) => {
      expect(step.status, step.out).toBe(0);
      expect(noticesOf(step.directive ?? {}).filter((said) => said === line(sha))).toHaveLength(1);
      expect(String(step.directive?.change_notices_note)).toContain("before they reply");
    };
    // The batch's checkpoint, then (the agent approves it itself) the step after it.
    carries(next());
    const approve = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc-bolt.ts"),
      "swarm-checkpoint", "--action", "approve", "--batch", "1", "--units", "alpha,beta", "--project-dir", pd,
    ], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, env: inChat(pd), stdout: "pipe", stderr: "pipe",
    });
    expect(approve.exitCode, `${approve.stdout}\n${approve.stderr}`).toBe(0);
    carries(next());
    // The person wrote after a step carried it: it was said, so it goes.
    personWrites(pd, "ok, carry on");
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([]);
    // The way back is real: the commit shows the combination, and reverting it puts alpha's file back.
    expect(git(pd, ["show", sha, "--", "src/shared.ts"])).toContain("+export const sharedBeta = 3;");
    git(pd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "revert", "--no-edit", sha]);
    expect(readFileSync(join(pd, "src", "shared.ts"), "utf-8")).toBe("export const shared = 2;\n");
  });

  test("a landing made as a merge commit is undone with git revert -m 1", () => {
    const pd = clashed("src/shared.ts", "main", undefined, null, true);
    const { out } = settled(pd, "merge");
    const sha = out.commit_sha.slice(0, 12);
    expect(out.notices ?? []).toEqual([]);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([line(sha, `git revert -m 1 ${sha}`)]);
    git(pd, ["-c", "user.name=t", "-c", "user.email=t@example.com", "revert", "--no-edit", "-m", "1", sha]);
    expect(readFileSync(join(pd, "src", "shared.ts"), "utf-8")).toBe("export const shared = 2;\n");
  });

  // On Claude Code's interactive CLI the next stage gate's box or the Stop hook shows it (t-gate-notice-in-box,
  // t-stop-attended-turn-ends), so it is kept marked and no step hands it to the agent.
  test("on Claude Code's interactive CLI the line is kept marked for the gate's box or the turn's end, and no step carries it", () => {
    const pd = clashed("src/shared.ts", "main", undefined, null, true);
    const { out } = settled(pd);
    const sha = out.commit_sha.slice(0, 12);
    const kept = JSON.parse(readFileSync(`${sessionRecordPath(pd, CHAT)}.person-lines`, "utf-8")) as { lines: Array<Record<string, unknown>> };
    expect(kept.lines.filter((entry) => entry.line === line(sha)).map((entry) => [entry.reply, entry.tool])).toEqual([[true, true]]);
    const step = runOrchestrateNext(join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts"), pd, [], {
      cwd: pd, env: { ...inChat(pd), CLAUDE_CODE_ENTRYPOINT: "cli" },
    });
    expect(step.status, step.out).toBe(0);
    expect(noticesOf(step.directive ?? {})).not.toContain(line(sha));
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([line(sha)]);
  });

  // The run this was found in: Guard Policy off, the agent changes a file after the landing and approves the
  // batch itself, and the person's next message asks to stop. Code Generation's own gate under the grant is
  // t-swarm-after-skeleton-approves'.
  test("the landing and the batch the agent approves both reach the one reply, each once", () => {
    const pd = clashed("src/shared.ts", "main", undefined, null, true);
    const path = seededStateFile(pd);
    writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, "- **Guard Policy**: off (set by you)"));
    const { out } = settled(pd);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
    const approve = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc-bolt.ts"),
      "swarm-checkpoint", "--action", "approve", "--batch", "1", "--units", "alpha,beta", "--project-dir", pd,
    ], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, env: inChat(pd), stdout: "pipe", stderr: "pipe",
    });
    expect(approve.exitCode, `${approve.stdout}\n${approve.stderr}`).toBe(0);
    const batch = JSON.parse(approve.stdout.toString().trim()) as { approved: boolean; notices?: string[] };
    expect(batch.approved).toBe(true);
    expect(batch.notices ?? []).toEqual([]);
    const reply = noticesOf(parkReply(pd));
    expect(reply.filter((said) => said === line(out.commit_sha.slice(0, 12)))).toHaveLength(1);
    expect(reply.filter((said) => said.startsWith("Files from the alpha Unit changed after its batch was checked:"))).toHaveLength(1);
    personWrites(pd, "thanks");
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([]);
  });

  test("in a workspace of several repositories, the way back runs git in the Unit's own repository", () => {
    const pd = clashed("src/shared.ts", "main", undefined, "repo-a", true);
    const repo = join(pd, "repo-a");
    expect(landInChat(pd, "beta").code).toBe(1);
    writeFileSync(join(repo, "src", "shared.ts"), COMBINED);
    git(repo, ["add", "src/shared.ts"]);
    const landed = landInChat(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = (JSON.parse(landed.out) as { commit_sha: string }).commit_sha.slice(0, 12);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([
      "Landed Unit beta with repo-a/src/shared.ts settled by hand against what was already on main. " +
        `\`git -C repo-a show ${sha} -- src/shared.ts\` shows how, and \`git -C repo-a revert ${sha}\` undoes the landing.`,
    ]);
    expect(git(repo, ["show", sha, "--", "src/shared.ts"])).toContain("+export const sharedBeta = 3;");
  });

  test("a gated run reads as before: the merge says the line itself, and nothing waits for the reply", () => {
    const pd = clashed();
    const { out } = settled(pd);
    expect(out.notices).toEqual(["Landed Unit beta with src/shared.ts settled by hand against what was already on main."]);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([]);
  });
});

// Under relaxed or off the batch check keeps each Unit's files that changed after the batch was checked, with one
// line each. Where every file a Unit's line names is one the landing settled by hand here, the landing's own line
// said them: the row is written and the line is not said again. A teammate's clone, which heard no landing line,
// still hears it (t-swarm-batch-approval-on-clone), and a line that also names a file nobody settled is said whole.
describe("after a landing settled by hand, the batch does not say again the files it settled", () => {
  const LANDED = "Landed Unit beta with src/shared.ts settled by hand against what was already on main.";
  const kept = (unit: string, files = "src/shared.ts") =>
    `Files from the ${unit} Unit changed after its batch was checked: ${files}. Kept them.`;
  function underPolicy(pd: string, policy: string): void {
    const path = seededStateFile(pd);
    writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, `- **Guard Policy**: ${policy} (set by you)`));
  }
  // beta clashes with alpha; both sides are combined in the main checkout and the same merge lands it.
  function settleBeta(pd: string, code = pd): { commit_sha: string; notices?: string[] } {
    expect(landInChat(pd, "beta").code).toBe(1);
    writeFileSync(join(code, "src", "shared.ts"), COMBINED);
    git(code, ["add", "src/shared.ts"]);
    const landed = landInChat(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    return JSON.parse(landed.out) as { commit_sha: string; notices?: string[] };
  }
  function batch(pd: string, action: string, extra: string[] = []) {
    const r = Bun.spawnSync([process.execPath, join(AIDLC_SRC, "tools", "aidlc-bolt.ts"),
      "swarm-checkpoint", "--action", action, "--batch", "1", "--units", "alpha,beta", ...extra, "--project-dir", pd,
    ], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: pd, env: inChat(pd), stdout: "pipe", stderr: "pipe",
    });
    expect(r.exitCode, `${r.stdout}\n${r.stderr}`).toBe(0);
    return JSON.parse(r.stdout.toString().trim()) as { ready: boolean; approved: boolean; notices?: string[] };
  }
  const keptRows = (pd: string) => readAuditShardEvents(pd)
    .filter((row) => row.event === "CHANGE_ACCEPTED" && auditBlockField(row.block, "Checkpoint") === "swarm-batch")
    .map((row) => [auditBlockField(row.block, "Unit"), auditBlockField(row.block, "Details")]);

  test.each(["relaxed", "off"])("%s: the landing says the file once, and the batch question writes each Unit's row and says nothing more", (policy) => {
    const pd = clashed();
    underPolicy(pd, policy);
    expect(settleBeta(pd).notices).toEqual([LANDED]);
    const question = batch(pd, "ask", ["--session", CHAT]);
    expect(question.ready).toBe(true);
    expect(question.notices).toBeUndefined();
    expect(keptRows(pd)).toEqual([["alpha", kept("alpha")], ["beta", kept("beta")]]);
    personWrites(pd, "Approve");
    const approved = batch(pd, "approve", ["--session", CHAT, "--user-input", "Approve"]);
    expect(approved.approved).toBe(true);
    expect(approved.notices).toBeUndefined();
  });

  test("a Unit's line that also names a file nobody settled is said whole, and only that line", () => {
    const pd = clashed();
    underPolicy(pd, "off");
    settleBeta(pd);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 9;\n");
    expect(batch(pd, "ask", ["--session", CHAT]).notices).toEqual([kept("alpha", "src/alpha.ts, src/shared.ts")]);
    expect(keptRows(pd)).toEqual([["alpha", kept("alpha", "src/alpha.ts, src/shared.ts")], ["beta", kept("beta")]]);
  });

  test("under Continue automatically, the batch the agent approves keeps only the landing's line for the reply", () => {
    const pd = clashed("src/shared.ts", "main", undefined, null, true);
    underPolicy(pd, "off");
    const sha = settleBeta(pd).commit_sha.slice(0, 12);
    const approved = batch(pd, "approve");
    expect(approved.approved).toBe(true);
    expect(approved.notices).toBeUndefined();
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([
      `${LANDED} \`git show ${sha} -- src/shared.ts\` shows how, and \`git revert ${sha}\` undoes the landing.`,
    ]);
    expect(keptRows(pd)).toEqual([["alpha", kept("alpha")], ["beta", kept("beta")]]);
  });

  test("in a workspace of several repositories, the file is named with its repository and not said again", () => {
    const pd = clashed("src/shared.ts", "main", undefined, "repo-a");
    underPolicy(pd, "off");
    settleBeta(pd, join(pd, "repo-a"));
    expect(batch(pd, "ask", ["--session", CHAT]).notices).toBeUndefined();
    expect(keptRows(pd)).toEqual([["alpha", kept("alpha", "repo-a/src/shared.ts")], ["beta", kept("beta", "repo-a/src/shared.ts")]]);
  });
});

describe("a parallel landing that clashes in a sibling repository", () => {
  test("the agent may combine the clashing file there, and the landing names it with its repository", () => {
    const pd = clashed("src/shared.ts", "main", undefined, "repo-a");
    const repo = join(pd, "repo-a");
    const clash = JSON.parse(land(pd, "beta").out) as Clash;
    expect(clash).toMatchObject({ status: "conflict", conflict_files: ["src/shared.ts"] });
    expect(clash.detail).toContain(`it is staged in ${repo}`);
    const shared = join(repo, "src", "shared.ts");
    expect(guard(pd, "Write", write(shared)).code).toBe(0);
    expect(guard(pd, "Edit", { file_path: shared, old_string: "<<<<<<< HEAD\n", new_string: "" }).code).toBe(0);
    expect(guard(pd, "Write", write(join(repo, "src", "beta.ts"))).code).toBe(2);
    // Dropped, the landing has nothing to combine; staged again, it clashes again.
    git(repo, ["reset", "--merge"]);
    expect(guard(pd, "Write", write(shared)).code).toBe(2);
    expect(JSON.parse(land(pd, "beta").out) as Clash).toMatchObject({ status: "conflict", conflict_files: ["src/shared.ts"] });
    writeFileSync(shared, COMBINED);
    git(repo, ["add", "src/shared.ts"]);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect((JSON.parse(landed.out) as { notices?: string[] }).notices)
      .toEqual(["Landed Unit beta with repo-a/src/shared.ts settled by hand against what was already on main."]);
    expect(readFileSync(shared, "utf-8")).toBe(COMBINED);
    const rows = readAuditShardEvents(pd).filter((row) => row.event === "SWARM_SOURCE_MERGED");
    expect(auditBlockField(rows[1].block, "Repo")).toBe("repo-a");
    expect(auditBlockField(rows[1].block, "Landed changes")).toBe("repo-a/src/shared.ts");
    expect(guard(pd, "Write", write(shared)).code).toBe(2);
    expect((nextDirective(pd) as { kind: string }).kind).toBe("run-stage");
  });
});

describe("a landing over the person's own change says so once it has landed", () => {
  const notes = (run: { err: string }) => run.err.split(/\r?\n/).filter((line) => line.includes("during the build"));
  const landedNotices = (run: { out: string }) => (JSON.parse(run.out) as { notices?: string[] }).notices;
  const accepted = (pd: string) => readAuditShardEvents(pd)
    .filter((row) => row.event === "CHANGE_ACCEPTED").map((row) => auditBlockField(row.block, "Changed"));
  const commit = (pd: string, paths: string[], message: string) => {
    git(pd, ["add", "--", ...paths]);
    git(pd, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qm", message]);
  };

  // Guard Policy off, as the feature scope sets it. Claude Code installed, so
  // .gitignore is AI-DLC's root integration: the Unit's source adds a line to
  // it, and an update the person took left another there not committed, so git
  // does not start the landing until it is committed in the main checkout.
  function recordInTheWay(personChanges: boolean): { pd: string; record: string } {
    const pd = fixture(["alpha"], CHECK, false, null, "off");
    const data = join(pd, ".claude", "tools", "data");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "harness.json"), JSON.stringify({ harnessDir: ".claude" }));
    writeFileSync(join(data, "aidlc-projection.json"), JSON.stringify({ rootIntegrations: [{ path: ".gitignore", policy: "managed-block" }] }));
    commit(pd, ["."], "install AI-DLC");
    appendAuditEntry("STAGE_STARTED", { Stage: STAGE, "Source Baseline": writeBaselineSourceSnapshot(pd, STAGE, workspaceSourceListing(pd)!) }, pd);
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    writeUnitSource(pd, "alpha", 2);
    const ignore = join(wt(pd), ".gitignore");
    writeFileSync(ignore, `${readFileSync(ignore, "utf-8")}dist/\n`);
    const checked = swarm(pd, ["check", "alpha"]);
    expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
    reviewRevisedSource(pd, "alpha", ["src/alpha.ts", ".gitignore"]);
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    const record = ".gitignore";
    // At the top, away from the Unit's line at the end, so git merges the two.
    writeFileSync(join(pd, record), `aidlc/active-memory/\n${readFileSync(join(pd, record), "utf-8")}`);
    if (personChanges) writeFileSync(join(pd, "CHANGELOG.md"), "## Unreleased\n");
    return { pd, record };
  }

  test("a landing git did not start says only that, and the landing that happens says their change once", () => {
    const { pd, record } = recordInTheWay(true);
    const refused = land(pd, "alpha");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("so git did not start it and nothing in the checkout changed");
    expect(notes(refused)).toEqual([]);
    commit(pd, [record], "AI-DLC's records");
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const said = "You changed CHANGELOG.md during the build; kept them and merged unit alpha.";
    expect(notes(landed)).toEqual([`note: ${said}`]);
    expect(landedNotices(landed)).toEqual([said]);
    expect(accepted(pd)).toEqual(["CHANGELOG.md"]);
  });

  test("with nothing of theirs changed, neither the stopped landing nor the one that happens says a change", () => {
    const { pd, record } = recordInTheWay(false);
    const refused = land(pd, "alpha");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("so git did not start it and nothing in the checkout changed");
    expect(notes(refused)).toEqual([]);
    commit(pd, [record], "AI-DLC's records");
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(landed.err).not.toContain("note:");
    expect(landedNotices(landed)).toBeUndefined();
    expect(accepted(pd)).toEqual([]);
  });

  test("a landing that clashes says only the clash, and once combined it lands and says their change once", () => {
    const pd = fixture(["alpha"], CHECK, false, null, "off");
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    writeUnitSource(pd, "alpha", 2);
    const checked = swarm(pd, ["check", "alpha"]);
    expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
    reviewRevisedSource(pd, "alpha");
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    // Their own edit to the Unit's file, committed while the Unit was built.
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 5;\n");
    commit(pd, ["src/alpha.ts"], "the person's own change");
    const clash = land(pd, "alpha");
    expect(clash.code).toBe(1);
    expect(JSON.parse(clash.out) as Clash).toMatchObject({ status: "conflict", conflict_files: ["src/alpha.ts"] });
    expect(notes(clash)).toEqual([]);
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 7;\n");
    git(pd, ["add", "src/alpha.ts"]);
    const landed = land(pd, "alpha");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const said = "You changed src/alpha.ts during the build; kept them and merged unit alpha.";
    expect(notes(landed)).toEqual([`note: ${said}`]);
    expect(landedNotices(landed))
      .toEqual([said, "Landed Unit alpha with src/alpha.ts settled by hand against what was already on main."]);
    expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 7;\n");
  });
});

// The person's own change on main (Guard Policy relaxed or off) clashes with a
// Unit's landing, and the clash is settled by keeping the Unit's version alone:
// the landing says their change is gone, with the way to see and undo it, and
// the line that said it was kept no longer names that file.
describe("a landing clash settled to the Unit's side over the person's own change", () => {
  const shaOf = (run: { out: string }) => (JSON.parse(run.out) as { commit_sha: string }).commit_sha.slice(0, 12);
  const mergeNotices = (run: { out: string }) => (JSON.parse(run.out) as { notices?: string[] }).notices ?? [];
  const commitIn = (dir: string, paths: string[], message: string) => {
    git(dir, ["add", "--", ...paths]);
    git(dir, ["-c", "user.name=AI-DLC Tests", "-c", "user.email=tests@example.com", "commit", "-qm", message]);
  };
  const theirs = (dir: string, paths: string[]) => {
    git(dir, ["checkout", "--theirs", "--", ...paths]);
    git(dir, ["add", "--", ...paths]);
  };
  const gone = (sha: string) =>
    "Landed Unit alpha with README.md settled by hand against what was already on main. " +
    "Only alpha's version of README.md was kept, so the change you made there is gone. " +
    `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`;

  // alpha's reviewed source also writes `unitFiles`; while it is built the
  // person changes `files` on main, commits them when the landing says so, and
  // the landing clashes. In `repo` when the project is a workspace.
  function clashedOverTheirs(
    policy: string, files: Record<string, string>, unitFiles: Record<string, string>,
    opts: { granted?: boolean; repo?: string } = {},
  ): { pd: string; code: string; landAgain: () => ReturnType<typeof land> } {
    const repo = opts.repo ?? null;
    const pd = fixture(["alpha"], CHECK, false, repo, policy);
    const code = repo === null ? pd : join(pd, repo);
    const prepared = prepare(pd);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    writeUnitSource(pd, "alpha", 2);
    for (const [path, content] of Object.entries(unitFiles)) writeFileSync(join(wt(pd, "alpha"), path), content);
    if (repo !== null) {
      cpSync(codeGenerationRecordDir(pd, "alpha"), codeGenerationRecordDir(wt(pd, "alpha"), "alpha"), { recursive: true, force: false });
    }
    expect(swarm(pd, ["check", "alpha"]).code).toBe(0);
    reviewRevisedSource(pd, "alpha", [...new Set(["src/alpha.ts", ...Object.keys(unitFiles)])]);
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(code, path), content);
    if (opts.granted) continueAutomatically(pd);
    const landAgain = () => (opts.granted ? landInChat(pd, "alpha") : land(pd, "alpha"));
    expect(landAgain().err).toContain("so git did not start it");
    commitIn(code, Object.keys(files), "the person's own change");
    const clash = landAgain();
    expect(clash.code, `${clash.out}\n${clash.err}`).toBe(1);
    expect((JSON.parse(clash.out) as Clash).status).toBe("conflict");
    return { pd, code, landAgain };
  }

  test("off: the landing says their change is gone, and no longer that it was kept", () => {
    const { pd, landAgain } = clashedOverTheirs("off", { "README.md": "seed, typo fixed\n" }, { "README.md": "seed, alpha docs\n" });
    theirs(pd, ["README.md"]);
    const landed = landAgain();
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual([gone(shaOf(landed))]);
    expect(landed.err).not.toContain("kept them");
  });

  test("relaxed, under Continue automatically: the kept line names only what was kept, and the reply says the rest", () => {
    const { pd, landAgain } = clashedOverTheirs(
      "relaxed", { "README.md": "seed, typo fixed\n", "CHANGELOG.md": "## Unreleased\n" }, { "README.md": "seed, alpha docs\n" },
      { granted: true },
    );
    theirs(pd, ["README.md"]);
    const landed = landAgain();
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual(["You changed CHANGELOG.md during the build; kept them and merged unit alpha."]);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([gone(shaOf(landed))]);
  });

  test("off, under Continue automatically: of two files settled by hand, the one combined is kept and only the other is gone", () => {
    const { pd, landAgain } = clashedOverTheirs(
      "off", { "README.md": "seed, typo fixed\n", "NOTES.md": "the person's notes\n" },
      { "README.md": "seed, alpha docs\n", "NOTES.md": "alpha's notes\n" }, { granted: true },
    );
    theirs(pd, ["README.md"]);
    writeFileSync(join(pd, "NOTES.md"), "the person's notes\nalpha's notes\n");
    git(pd, ["add", "NOTES.md"]);
    const landed = landAgain();
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(mergeNotices(landed)).toEqual(["You changed NOTES.md during the build; kept them and merged unit alpha."]);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([
      "Landed Unit alpha with 2 files settled by hand against what was already on main: NOTES.md, README.md. " +
        "Only alpha's version of README.md was kept, so the change you made there is gone. " +
        `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });

  test("in a workspace of several repositories: the file with its repository, and git run there", () => {
    const { code, landAgain } = clashedOverTheirs("off", { "src/alpha.ts": "export const alpha = 5;\n" }, {}, { repo: "repo-a" });
    theirs(code, ["src/alpha.ts"]);
    const landed = landAgain();
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(mergeNotices(landed)).toEqual([
      "Landed Unit alpha with repo-a/src/alpha.ts settled by hand against what was already on main. " +
        "Only alpha's version of repo-a/src/alpha.ts was kept, so the change you made there is gone. " +
        `\`git -C repo-a show ${sha} -- src/alpha.ts\` shows what changed, and \`git -C repo-a revert ${sha}\` undoes the landing.`,
    ]);
    expect(git(code, ["show", sha, "--", "src/alpha.ts"])).toContain("-export const alpha = 5;");
  });

  test("a name no shell quoting passes: the lines read as before", () => {
    const { pd, landAgain } = clashedOverTheirs("off", { "notes!.md": "the person's notes\n" }, { "notes!.md": "alpha's notes\n" });
    theirs(pd, ["notes!.md"]);
    const landed = landAgain();
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual([
      "You changed notes!.md during the build; kept them and merged unit alpha.",
      "Landed Unit alpha with notes!.md settled by hand against what was already on main.",
    ]);
  });

  // The kept list names ten files and counts the rest; README.md is the tenth.
  test("a file the kept line only counts: the lines read as before", () => {
    const many = Object.fromEntries(["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "Z"].map((name) => [`${name}.md`, `${name}\n`]));
    const { pd, landAgain } = clashedOverTheirs("off", { ...many, "README.md": "seed, typo fixed\n" }, { "README.md": "seed, alpha docs\n" });
    theirs(pd, ["README.md"]);
    const landed = landAgain();
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual([
      "You changed A1.md, A2.md, A3.md, A4.md, A5.md, A6.md, A7.md, A8.md, A9.md, README.md (and 1 more) during the build; kept them and merged unit alpha.",
      "Landed Unit alpha with README.md settled by hand against what was already on main.",
    ]);
  });

  // alpha lands; then (`before`: first) the person changes `files` on main;
  // beta, which also writes README.md when `clash`, lands after them: kept as
  // the first landing keeps them, or, clashing, settled to beta's side.
  function laterLanding(
    policy: string, files: Record<string, string>,
    opts: { clash?: boolean; granted?: boolean; earlierRow?: boolean; before?: boolean; asked?: boolean; unconverged?: boolean } = {},
  ): { pd: string; landed: ReturnType<typeof land> } {
    const pd = fixture(["alpha", "beta"], CHECK, false, null, policy);
    if (opts.unconverged) {
      // A kept change naming the files, written before any Unit of this Code Generation converged.
      appendAuditEntry("CHANGE_ACCEPTED", {
        Stage: STAGE, Unit: "beta", Checkpoint: "swarm-batch", Changed: Object.keys(files).join(", "),
        Recorded: "sha256:earlier", Current: "sha256:earlier-current",
        Details: `You changed ${Object.keys(files).join(", ")} during the build; kept them and merged unit beta.`,
      }, pd);
    }
    expect(swarm(pd, ["prepare", "--batch", "1", "--units", "alpha,beta", "--base", "main"]).code).toBe(0);
    writeUnitSource(pd, "alpha", 2);
    writeUnitSource(pd, "beta", 3);
    if (opts.clash) writeFileSync(join(wt(pd, "beta"), "README.md"), "seed, beta docs\n");
    for (const [unit, writes] of [["alpha", ["src/alpha.ts"]], ["beta", ["src/beta.ts", ...(opts.clash ? ["README.md"] : [])]]] as const) {
      expect(swarm(pd, ["check", unit]).code).toBe(0);
      reviewRevisedSource(pd, unit, [...writes]);
    }
    expect(swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]).code).toBe(0);
    if (opts.granted) continueAutomatically(pd);
    const landUnit = (unit: string) => (opts.granted ? landInChat(pd, unit) : land(pd, unit));
    const change = () => { for (const [path, content] of Object.entries(files)) writeFileSync(join(pd, path), content); };
    if (opts.before) change();
    expect(landUnit("alpha").code).toBe(0);
    if (!opts.before) change();
    if (opts.asked) {
      // A request recorded for the file while the work was under strict.
      appendAuditEntry("MAIN_CHECKOUT_CHANGE_ALLOWED", {
        Stage: STAGE, "Run floor": mainCheckoutChangeRunFloor(pd), Paths: JSON.stringify(Object.keys(files)), "Message Id": "0badc0de",
      }, pd);
    }
    if (opts.earlierRow) {
      // What an earlier release's landing wrote for this change before it stopped.
      const merged = readAuditShardEvents(pd).filter((row) => row.event === "SWARM_SOURCE_MERGED").at(-1)!;
      appendAuditEntry("CHANGE_ACCEPTED", {
        Stage: STAGE, Unit: "beta", Checkpoint: "swarm-batch", Changed: "(paths unavailable)",
        Recorded: auditBlockField(merged.block, "Source Fingerprint")!, Current: workspaceSourceFingerprint(pd)!,
        Details: "The main checkout changed during the build; kept it and merged unit beta.",
      }, pd);
    }
    if (!opts.clash) return { pd, landed: landUnit("beta") };
    expect(landUnit("beta").err).toContain("so git did not start it");
    commitIn(pd, Object.keys(files), "the person's own change");
    expect(landUnit("beta").code).toBe(1);
    theirs(pd, ["README.md"]);
    return { pd, landed: landUnit("beta") };
  }
  const keptRows = (pd: string) => readAuditShardEvents(pd).filter((row) => row.event === "CHANGE_ACCEPTED")
    .map((row) => [auditBlockField(row.block, "Unit"), auditBlockField(row.block, "Changed")]);
  const goneFor = (unit: string, sha: string) =>
    `Landed Unit ${unit} with README.md settled by hand against what was already on main. ` +
    `Only ${unit}'s version of README.md was kept, so the change you made there is gone. ` +
    `\`git show ${sha} -- README.md\` shows what changed, and \`git revert ${sha}\` undoes the landing.`;

  test("off: a later landing names the files the person changed, as the first landing does", () => {
    const { pd, landed } = laterLanding("off", { "CHANGELOG.md": "## Unreleased\n" });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual(["You changed CHANGELOG.md during the build; kept them and merged unit beta."]);
    expect(keptRows(pd)).toEqual([["beta", "CHANGELOG.md"]]);
  });

  test("off, gated: a later landing that kept only beta's version says the person's change is gone", () => {
    const { pd, landed } = laterLanding("off", { "README.md": "seed, typo fixed\n" }, { clash: true });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual([goneFor("beta", shaOf(landed))]);
    expect(keptRows(pd)).toEqual([["beta", "README.md"]]);
  });

  test("relaxed, under Continue automatically: the same at a later landing, in the person's next reply", () => {
    const { pd, landed } = laterLanding("relaxed", { "README.md": "seed, typo fixed\n" }, { clash: true, granted: true });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual([]);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([goneFor("beta", shaOf(landed))]);
  });

  test("a kept row an earlier release wrote with no files: the lines read as before", () => {
    const { pd, landed } = laterLanding("off", { "README.md": "seed, typo fixed\n" }, { clash: true, earlierRow: true });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(keptRows(pd)).toEqual([["beta", "(paths unavailable)"]]);
    expect(mergeNotices(landed)).toEqual([
      "The main checkout changed during the build; kept it and merged unit beta.",
      "Landed Unit beta with README.md settled by hand against what was already on main.",
    ]);
  });

  // The usual order: the person's change is there when the first Unit lands.
  test("off, gated: a change an earlier landing kept, dropped by a later one: that landing says it", () => {
    const { pd, landed } = laterLanding("off", { "README.md": "seed, typo fixed\n" }, { clash: true, before: true });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(keptRows(pd)).toEqual([["alpha", "README.md"]]);
    expect(mergeNotices(landed)).toEqual([goneFor("beta", shaOf(landed))]);
  });

  // Under relaxed and off only the kept rows name the person's change, never a request recorded under strict.
  test("relaxed: a recorded request with no kept row naming the file: the lines read as before", () => {
    const { pd, landed } = laterLanding("relaxed", { "README.md": "seed, typo fixed\n" }, { clash: true, earlierRow: true, asked: true });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(keptRows(pd)).toEqual([["beta", "(paths unavailable)"]]);
    expect(mergeNotices(landed)).toEqual([
      "The main checkout changed during the build; kept it and merged unit beta.",
      "Landed Unit beta with README.md settled by hand against what was already on main.",
    ]);
  });

  test("off: a kept change from before this Code Generation's Units converged does not count: the lines read as before", () => {
    const { pd, landed } = laterLanding("off", { "README.md": "seed, typo fixed\n" }, { clash: true, earlierRow: true, unconverged: true });
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(keptRows(pd)).toEqual([["beta", "README.md"], ["beta", "(paths unavailable)"]]);
    expect(mergeNotices(landed)).toEqual([
      "The main checkout changed during the build; kept it and merged unit beta.",
      "Landed Unit beta with README.md settled by hand against what was already on main.",
    ]);
  });

  test("a later landing with nothing changed on main writes no kept row", () => {
    const { pd, landed } = laterLanding("off", {});
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(mergeNotices(landed)).toEqual([]);
    expect(keptRows(pd)).toEqual([]);
  });

  test("a file nobody changed on main, settled to a Unit's side: the line reads as before", () => {
    const pd = clashed("src/shared.ts", "main", undefined, null, true);
    const path = seededStateFile(pd);
    writeFileSync(path, readFileSync(path, "utf-8").replace(/^- \*\*Change Control\*\*: .*$/m, "- **Guard Policy**: off (set by you)"));
    expect(landInChat(pd, "beta").code).toBe(1);
    theirs(pd, ["src/shared.ts"]);
    const landed = landInChat(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = shaOf(landed);
    expect(mergeNotices(landed)).toEqual([]);
    expect(pendingPersonLines(pd, CHAT).lines).toEqual([
      "Landed Unit beta with src/shared.ts settled by hand against what was already on main. " +
        `\`git show ${sha} -- src/shared.ts\` shows how, and \`git revert ${sha}\` undoes the landing.`,
    ]);
  });
});

// A Unit with nothing to change: on a loop-back replay the Units the fix does
// not touch are already green and get no builder turn, so their reviewed source
// is the base they forked from, and the squash brings nothing the main checkout
// does not already hold. git has nothing to commit, so no commit is made, no
// hook runs, and the Unit lands on the commit main is at.
describe("a parallel Unit with nothing to change lands without a commit", () => {
  const squashMessage = (pd: string) => join(pd, ".git", "SQUASH_MSG");
  const merged = (pd: string) => readAuditShardEvents(pd).filter((row) => row.event === "SWARM_SOURCE_MERGED");

  // Units built in parallel; only those in `changed` write their file. Each converges and is reviewed READY.
  function built(units: string[], changed: string[]): string {
    const pd = fixture(units);
    const prepared = swarm(pd, ["prepare", "--batch", "1", "--units", units.join(","), "--base", "main"]);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    units.forEach((unit, index) => {
      if (changed.includes(unit)) writeUnitSource(pd, unit, index + 2);
      const checked = swarm(pd, ["check", unit]);
      expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
      reviewRevisedSource(pd, unit, changed.includes(unit) ? [`src/${unit}.ts`] : []);
    });
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", units.join(","), "--claimed", units.join(",")]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    return pd;
  }

  function refuseEveryCommit(pd: string): void {
    const dir = join(pd, ".git", "hooks");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "pre-commit");
    writeFileSync(path, "#!/bin/sh\necho 'no commits today' >&2\nexit 1\n");
    chmodSync(path, 0o755);
  }

  test("its row is written, the batch goes on, no hook runs, and the same merge again changes nothing", () => {
    const pd = built(["alpha", "beta"], ["alpha"]);
    expect(land(pd, "alpha").code).toBe(0);
    refuseEveryCommit(pd);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const out = JSON.parse(landed.out) as { emitted: string; commit_sha: string; notices?: string[] };
    expect(out.emitted).toBe("WORKTREE_MERGED");
    expect(out.commit_sha).toBe(head);
    expect(out.notices).toBeUndefined();
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(merged(pd).map((row) => auditBlockField(row.block, "Unit name"))).toEqual(["alpha", "beta"]);
    expect(auditBlockField(merged(pd)[1].block, "Merge commit")).toBe(head);
    expect(auditBlockField(merged(pd)[1].block, "Landed changes")).toBeNull();
    expect(existsSync(squashMessage(pd))).toBe(false);
    expect(existsSync(wt(pd, "beta"))).toBe(false);
    expect((nextDirective(pd) as { kind: string }).kind).toBe("run-stage");
    const again = land(pd, "beta");
    expect(again.code, `${again.out}\n${again.err}`).toBe(0);
    expect(JSON.parse(again.out)).toMatchObject({ emitted: null, source_authority: head, cleanup_reconciled: true });
    expect(merged(pd)).toHaveLength(2);
  });

  test("when no Unit has anything to change, each lands on the commit the batch started from", () => {
    const pd = built(["alpha", "beta"], []);
    const head = git(pd, ["rev-parse", "HEAD"]);
    for (const unit of ["alpha", "beta"]) {
      const landed = land(pd, unit);
      expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    }
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(merged(pd).map((row) => auditBlockField(row.block, "Merge commit"))).toEqual([head, head]);
    const chain = currentSwarmSourceMergeChain(pd, STAGE);
    expect(chain.state).toBe("ready");
    expect(chain.state === "ready" ? [...chain.units].sort() : []).toEqual(["alpha", "beta"]);
    expect(existsSync(squashMessage(pd))).toBe(false);
    expect((nextDirective(pd) as { kind: string }).kind).toBe("run-stage");
  });

  test("a landing an earlier release left staged with nothing in it lands on the same merge", () => {
    const pd = built(["alpha", "beta"], ["alpha"]);
    expect(land(pd, "alpha").code).toBe(0);
    // What that release's landing ran before its `git commit` found nothing to commit.
    const source = auditBlockField(readAuditShardEvents(pd).filter((row) =>
      row.event === "SWARM_UNIT_CONVERGED" && auditBlockField(row.block, "Unit name") === "beta").at(-1)!.block, "Source Commit")!;
    git(pd, ["merge", "--squash", source]);
    expect(readFileSync(squashMessage(pd), "utf-8")).toContain(`commit ${source}`);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const landed = land(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(merged(pd).map((row) => auditBlockField(row.block, "Unit name"))).toEqual(["alpha", "beta"]);
    expect(existsSync(squashMessage(pd))).toBe(false);
  });

  test("a clash settled by keeping what main has lands without a commit, and offers no undo", () => {
    const pd = fixture(["alpha", "beta"]);
    const prepared = swarm(pd, ["prepare", "--batch", "1", "--units", "alpha,beta", "--base", "main"]);
    expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
    // alpha builds its own file and the shared one; beta only the shared one.
    writeUnitSource(pd, "alpha", 2);
    writeFileSync(join(wt(pd, "alpha"), "src", "shared.ts"), "export const shared = 2;\n");
    writeFileSync(join(wt(pd, "beta"), "src", "shared.ts"), "export const shared = 3;\n");
    for (const [unit, writes] of [["alpha", ["src/alpha.ts", "src/shared.ts"]], ["beta", ["src/shared.ts"]]] as const) {
      const checked = swarm(pd, ["check", unit]);
      expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
      reviewRevisedSource(pd, unit, [...writes]);
    }
    const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]);
    expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
    continueAutomatically(pd);
    expect(landInChat(pd, "alpha").code).toBe(0);
    expect(landInChat(pd, "beta").code).toBe(1);
    git(pd, ["checkout", "--ours", "--", "src/shared.ts"]);
    git(pd, ["add", "src/shared.ts"]);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const landed = landInChat(pd, "beta");
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect((JSON.parse(landed.out) as { notices?: string[] }).notices ?? []).toEqual([]);
    // No commit was made, so there is nothing to show or revert: a revert of main's commit would undo alpha.
    expect(pendingPersonLines(pd, CHAT).lines)
      .toEqual(["Landed Unit beta with src/shared.ts settled by hand against what was already on main."]);
    expect(existsSync(squashMessage(pd))).toBe(false);
    // git's clash hint stays: only comment lines, which git strips from the person's next commit message.
    const mergeMessage = join(pd, ".git", "MERGE_MSG");
    const kept = existsSync(mergeMessage) ? readFileSync(mergeMessage, "utf-8").split(/\r?\n/) : [];
    expect(kept.filter((text) => text.trim() !== "" && !text.startsWith("#"))).toEqual([]);
    expect(merged(pd).map((row) => auditBlockField(row.block, "Unit name"))).toEqual(["alpha", "beta"]);
  });

  test("landed as a merge commit, a Unit with nothing to change still gets its merge commit", () => {
    const pd = built(["alpha", "beta"], ["alpha"]);
    expect(land(pd, "alpha").code).toBe(0);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const landed = runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
      "merge", "--slug", boltSlugForUnit("beta"), "--target", "main", "--strategy", "merge", "--project-dir", pd,
    ]);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    const sha = (JSON.parse(landed.out) as { commit_sha: string }).commit_sha;
    expect(sha).not.toBe(head);
    expect(git(pd, ["rev-list", "--parents", "-n", "1", sha]).split(" ")).toHaveLength(3);
    expect(auditBlockField(merged(pd)[1].block, "Merge commit")).toBe(sha);
  });
});
