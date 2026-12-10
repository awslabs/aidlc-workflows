// covers: subcommand:aidlc-utility:intent-create, function:acquireAuditLock, function:sayWhileWaitingForLocks
//
// intent create waits for the workspace lock while another AI-DLC process
// holds it, for as long as the workspace backstop allows, and in a Claude Code
// project first while it settles a pending Claude turn under the same lock.
// It says so once, on stdout, while it is still waiting, so the person and the
// agent can tell a waiting command from one that never ran. It stays quiet
// under the dispatcher's --json, and in the Kiro reply child, whose pointer
// line already says the command is still running. Under the lock, a round
// stopped by a dead owner's folder that a program holds does not give the
// notice: waiting does not free that folder.
//
// Mechanism: cli - this process holds the workspace lock and spawns the
// shipped intent-create against temp projects, reading its output from pipes
// as it comes, then releases the lock; the lock cases call acquireAuditLock in
// process with the fault hooks and the process's wait notice set.

import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _setAuditLockFaultHooksForTests,
  acquireAuditLock,
  auditLockDir,
  releaseAuditLock,
} from "../../core/tools/aidlc-lib.ts";
import { CLAUDE_TURNS_PENDING_DIR } from "../../core/tools/aidlc-claude-turn-pending.ts";
import { KIRO_REPLY_TEE_ENV } from "../../core/tools/aidlc-kiro-ide-terminal.ts";
import { _setLockFolderHeldGiveUpMsForTests } from "../../core/tools/aidlc-lock-line.ts";
import { sayWhileWaitingForLocks } from "../../core/tools/aidlc-locks.ts";
import { cleanupTestProject, setupIntegrationProject } from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const WAITING = "AI-DLC is waiting to make changes in this project. Leave this command running.";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) cleanupTestProject(dir);
});

function countOf(text: string, line: string): number {
  return text.split("\n").filter((l) => l === line).length;
}

// What a pipe has delivered so far: a line the child queued instead of writing
// shows here only once it is written.
function collect(stream: ReadableStream<Uint8Array>): { text: () => string; done: Promise<void> } {
  let text = "";
  const decoder = new TextDecoder();
  const done = (async () => {
    for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  })();
  return { text: () => text, done };
}

function spawnCreate(proj: string, name: string, extraEnv: Record<string, string> = {}) {
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      join(proj, ".claude", "tools", "aidlc-utility.ts"),
      "intent-create",
      "--scope",
      "feature",
      "--arguments",
      `build a small todo app (${name})`,
      "--project-dir",
      proj,
    ],
    cwd: proj,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, CLAUDE_PROJECT_DIR: proj, ...extraEnv },
  });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const exited = (async () => {
    const code = await child.exited;
    await Promise.all([stdout.done, stderr.done]);
    return code;
  })();
  return { child, exited, stdout: stdout.text, stderr: stderr.text };
}

// Holds the workspace lock until `ready` is true (or the startup budget runs
// out, or a child it waits on exits), `after` ms more, then releases it; says
// whether `ready` came while the lock was held.
async function holdUntil(
  proj: string,
  ready: () => boolean,
  running: () => boolean,
  after = 1_000,
): Promise<boolean> {
  const deadline = performance.now() + (remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS) ?? NATIVE_STARTUP_TIMEOUT_MS);
  let seen = false;
  while (performance.now() < deadline && running()) {
    if (ready()) {
      seen = true;
      break;
    }
    await Bun.sleep(100);
  }
  await Bun.sleep(after);
  releaseAuditLock(proj);
  return seen;
}

function heldProject(): string {
  const proj = setupIntegrationProject({ noAidlcDocs: true, stripEnvScope: true });
  tempDirs.push(proj);
  expect(acquireAuditLock(proj, 0, 1)).toBe(true);
  return proj;
}

describe("intent create says it is waiting for the workspace", () => {
  for (const [name, pendingClaudeTurn] of [
    ["at its own lock", false],
    ["while it settles a pending Claude turn first", true],
  ] as const) {
    test(`it says so once, ${name}, while it is still waiting, then creates the work when the lock is free`, async () => {
      const proj = heldProject();
      if (pendingClaudeTurn) {
        mkdirSync(join(proj, CLAUDE_TURNS_PENDING_DIR), { recursive: true });
        writeFileSync(join(proj, CLAUDE_TURNS_PENDING_DIR, "chat-1.json"), "[]\n");
      }
      const run = spawnCreate(proj, "waiting");
      const running = () => run.child.exitCode === null;
      const seen = await holdUntil(proj, () => running() && run.stdout().includes(WAITING), running);
      const exit = await run.exited;
      expect(seen, run.stdout()).toBe(true);
      expect(exit, run.stderr()).toBe(0);
      expect(countOf(run.stdout(), WAITING)).toBe(1);
      expect(run.stdout()).toContain("Intent created:");
      // Not on stderr: a Windows PowerShell 5.1 script that stops on errors
      // would stop at a line it captures there.
      expect(run.stderr()).not.toContain(WAITING);
      // The settlement ran: a chat file with nothing left pending goes.
      if (pendingClaudeTurn) expect(existsSync(join(proj, CLAUDE_TURNS_PENDING_DIR, "chat-1.json"))).toBe(false);
    });
  }

  test("a stdout reader that has gone loses only the line: the command still creates the work", async () => {
    const proj = heldProject();
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        join(proj, ".claude", "tools", "aidlc-utility.ts"),
        "intent-create",
        "--scope",
        "feature",
        "--arguments",
        "build a small todo app",
        "--project-dir",
        proj,
      ],
      cwd: proj,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    await child.stdout.cancel();
    const stderr = collect(child.stderr);
    // Started after it, a plain run says the line once it reaches the notice;
    // the lock stays held for twice the notice time after that, so the
    // closed-pipe run has written to its pipe by the time the lock frees.
    const witness = spawnCreate(proj, "witness");
    const seen = await holdUntil(
      proj,
      () => witness.stdout().includes(WAITING),
      () => child.exitCode === null && witness.child.exitCode === null,
      4_000,
    );
    await Promise.all([child.exited, witness.exited]);
    await stderr.done;
    // The work is made whatever then happens to its own closing lines on the
    // closed stdout: two records, the witness's and this one's.
    const made = readdirSync(join(proj, "aidlc", "spaces", "default", "intents"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.includes("build-a-small-todo-app"));
    expect(made.length, stderr.text()).toBe(2);
    expect(seen, witness.stdout()).toBe(true);
  });

  for (const [name, env] of [
    ["--json", { AIDLC_ROUTE_OUTPUT_MODE: "json" }],
    ["the Kiro reply child", { [KIRO_REPLY_TEE_ENV]: "1" }],
  ] as const) {
    test(`it stays quiet under ${name}`, async () => {
      const proj = heldProject();
      // Started first; the witness is a plain run that says the line once it
      // reaches the notice. The lock stays held for twice the notice time
      // after that, so a quiet run that started its wait later still reaches it.
      const quiet = spawnCreate(proj, "quiet", env);
      const witness = spawnCreate(proj, "witness");
      const seen = await holdUntil(
        proj,
        () => witness.stdout().includes(WAITING),
        () => quiet.child.exitCode === null && witness.child.exitCode === null,
        4_000,
      );
      const exits = await Promise.all([quiet.exited, witness.exited]);
      expect(seen, witness.stdout()).toBe(true);
      expect(exits, `${quiet.stderr()}\n${witness.stderr()}`).toEqual([0, 0]);
      expect(quiet.stdout()).not.toContain(WAITING);
      expect(quiet.stderr()).not.toContain(WAITING);
    });
  }
});

describe("the process's lock wait notice", () => {
  const lockProjects: string[] = [];
  afterEach(() => {
    sayWhileWaitingForLocks(null);
    _setAuditLockFaultHooksForTests(null);
    _setLockFolderHeldGiveUpMsForTests(null);
    for (const proj of lockProjects.splice(0)) {
      rmSync(auditLockDir(proj), { recursive: true, force: true });
      rmSync(proj, { recursive: true, force: true });
    }
  });

  function seedOwner(proj: string, pid: number): void {
    const lockDir = auditLockDir(proj);
    const token = randomUUID();
    mkdirSync(join(lockDir, token), { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid, startedAtMs: Math.floor(performance.timeOrigin + performance.now()), reapLiveOwnerAfterStale: true, token,
    }));
  }

  function lockProject(): string {
    const proj = mkdtempSync(join(tmpdir(), "aidlc-wait-notice-"));
    lockProjects.push(proj);
    return proj;
  }

  test("runs once while a live owner holds the lock", () => {
    const proj = lockProject();
    // This process with no generation recorded: alive, never reaped.
    seedOwner(proj, process.pid);
    let notices = 0;
    sayWhileWaitingForLocks(() => notices++);
    expect(acquireAuditLock(proj, 60, 100)).toBe(false);
    expect(notices).toBe(1);
  });

  test("does not run while the rounds meet a dead owner's folder that a program holds", () => {
    _setLockFolderHeldGiveUpMsForTests(4_000);
    const proj = lockProject();
    seedOwner(proj, 2_000_000_000);
    _setAuditLockFaultHooksForTests({ failReapRename: () => true });
    let notices = 0;
    sayWhileWaitingForLocks(() => notices++);
    expect(acquireAuditLock(proj, 100, 100)).toBe(false);
    expect(notices).toBe(0);
  });
});
