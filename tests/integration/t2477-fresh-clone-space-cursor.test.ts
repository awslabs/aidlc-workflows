// covers: function:spaceHoldingTheWork, function:otherSpaceWithWork, function:namedActiveSpace, function:ensureActiveSpaceCursor, function:auditLockIdentity, subcommand:aidlc-utility:status, subcommand:aidlc-utility:intent
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AIDLC_SRC, cleanupTestProject, createTestProject, FIXTURES_DIR, REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { auditLockIdentity, createIntent, readSessionBinding, writeSessionBinding } from "../../dist/claude/.claude/tools/aidlc-lib.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

const BUN = process.execPath;
const UTIL = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const DISPATCHER = join(AIDLC_SRC, "tools", "aidlc.ts");
const SESSION = "01995100-0000-7000-8000-000000002477";
const SECOND = "01995100-0000-7000-8000-000000002478";

let proj = "";
let sessions = "";

function tool(path: string, args: string[], session: string): { code: number; stdout: string; stderr: string } {
  const r = Bun.spawnSync({
    cmd: [BUN, path, ...args],
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIDLC_SESSION_OVERRIDE: session },
  });
  return { code: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

function util(args: string[], session = SESSION): { code: number; stdout: string; stderr: string } {
  return tool(UTIL, [...args, "--project-dir", proj], session);
}

// Status as the person's own terminal runs it: no host names a chat there.
function statusAtATerminal(): string {
  const env = { ...process.env };
  for (const key of ["AIDLC_SESSION_OVERRIDE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "CODEX_THREAD_ID", "KIRO_SESSION_ID"]) delete env[key];
  const r = Bun.spawnSync({ cmd: [BUN, UTIL, "status", "--project-dir", proj], stdout: "pipe", stderr: "pipe", env });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return r.stdout.toString();
}

function next(session: string, words: string[] = []): Record<string, unknown> {
  const res = tool(ORCH, ["next", "--project-dir", proj, ...words], session);
  expect(res.code, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

// One of Claude Code's hooks as the host runs it: the chat's start, then the person's message.
function hook(name: string, payload: Record<string, unknown>): void {
  const env: Record<string, string | undefined> = { ...process.env, AIDLC_PROJECT_DIR: proj, CLAUDE_PROJECT_DIR: proj };
  delete env.AIDLC_SESSION_OVERRIDE;
  delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
  const r = Bun.spawnSync({
    cmd: [BUN, DISPATCHER, "engine", "hook", name],
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
}

function openChat(session: string): void {
  hook("session-start", { hook_event_name: "SessionStart", source: "startup", session_id: session });
  hook("record-human-turn", { hook_event_name: "UserPromptSubmit", prompt: "/aidlc", session_id: session });
}

const spaceCursor = (): string => readFileSync(join(proj, "aidlc", "active-space"), "utf-8").trim();

function seed(space: string, label: string): string {
  const created = createIntent(proj, label, space, "feature");
  const recordDir = join(proj, "aidlc", "spaces", space, "intents", created.dirName);
  cpSync(join(FIXTURES_DIR, "state-construction.md"), join(recordDir, "aidlc-state.md"));
  return created.dirName;
}

function cloneOf(records: Array<[string, string]>): string[] {
  proj = createTestProject();
  sessions = join(proj, "aidlc", ".aidlc-engine", "sessions");
  const dirs = records.map(([space, label]) => seed(space, label));
  rmSync(join(proj, "aidlc", "active-space"), { force: true });
  for (const [space] of records) {
    rmSync(join(proj, "aidlc", "spaces", space, "intents", "active-intent"), { force: true });
  }
  rmSync(sessions, { recursive: true, force: true });
  return dirs;
}

function bindingFiles(): string[] {
  return existsSync(sessions) ? readdirSync(sessions).filter((name) => name.endsWith(".binding.json")) : [];
}

beforeEach(() => {
  proj = "";
});

afterEach(() => {
  if (proj !== "") cleanupTestProject(proj);
  proj = "";
});

describe("t2477 a fresh clone whose committed work sits in a named space", () => {
  test("status at a terminal finds the work and prints its block, with nothing above it", () => {
    cloneOf([["teamx", "spike-billing"]]);

    const out = statusAtATerminal();

    expect(out).toStartWith("AI-DLC Workflow Status");
    expect(out).toContain("Test widget feature for e-commerce platform");
  });

  test("an intent lock taken without a space names the space holding the work", () => {
    const [record] = cloneOf([["teamx", "spike-billing"]]);

    expect(auditLockIdentity(proj, record)).toContain("\u0000teamx\u0000");
    expect(auditLockIdentity(proj, record)).toBe(auditLockIdentity(proj, record, "teamx"));
    expect(auditLockIdentity(proj)).not.toContain("teamx");

    mkdirSync(join(proj, "aidlc", "spaces", "default"), { recursive: true });
    writeFileSync(join(proj, "aidlc", "active-space"), "default\n", "utf-8");

    expect(auditLockIdentity(proj, record)).toContain("\u0000default\u0000");
  });

  // A host that ran no session start: the chat is answered as its first contact
  // would settle it (the work is a teammate's, so none is selected), unsettled.
  test("status in a chat lists the work and binds no chat", () => {
    const [record] = cloneOf([["teamx", "spike-billing"]]);

    for (let look = 0; look < 2; look++) {
      const res = util(["status"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toStartWith(
        'No work is selected in this conversation. Work in this project (space "teamx"):\n' +
          `  spike-billing (record ${record}): at Functional Design\n\n`,
      );
      expect(bindingFiles()).toEqual([]);
      expect(readSessionBinding(proj, SESSION)).toBeNull();
    }
  });

  test("two spaces each holding in-flight work are listed under their own headings, and none is picked", () => {
    const [first, second] = cloneOf([["teamx", "spike-billing"], ["squad", "fix-login"]]);

    const res = util(["status"]);

    expect(res.code).toBe(0);
    expect(res.stdout).toBe(
      'No work is selected in this conversation. Work in this project (space "squad"):\n' +
        `  fix-login (record ${second}): at Functional Design\n` +
        'Work in this project (space "teamx"):\n' +
        `  spike-billing (record ${first}): at Functional Design\n` +
        "\nTo carry on with one, or go back to one of its stages: /aidlc intent <record>\n" +
        'To start new work: /aidlc "build the auth service"\n',
    );

    const named = util(["status", "--space", "teamx"]);

    expect(named.code).toBe(0);
    expect(named.stdout).toStartWith("AI-DLC Workflow Status");
    expect(named.stdout).not.toContain(second);
  });

  test("a record this chat already bound to is shown", () => {
    const [record] = cloneOf([["teamx", "spike-billing"]]);
    writeSessionBinding(proj, SESSION, "teamx", record, "switch");

    const res = util(["status"]);

    expect(res.code).toBe(0);
    expect(res.stdout).toStartWith("AI-DLC Workflow Status");
    expect(res.stdout).toContain("Test widget feature for e-commerce platform");
    expect(readSessionBinding(proj, SESSION)).toMatchObject({ space: "teamx", intent: record });
  });
});

describe("t2477 every chat of the clone, not only the first", () => {
  test("a second chat still finds the work: the session start writes the space that holds it", () => {
    const [record] = cloneOf([["teamx", "spike-billing"]]);
    for (const session of [SESSION, SECOND]) {
      openChat(session);
      expect(spaceCursor()).toBe("teamx");
      const ask = next(session);
      expect(ask.ask_type, JSON.stringify(ask)).toBe("intent-pick");
      expect(ask.available_intents).toEqual([record]);
      expect(String(ask.question)).toContain('in space "teamx"');
    }
  });

  test("status in the second chat names the space in its heading", () => {
    const [record] = cloneOf([["teamx", "spike-billing"]]);
    openChat(SESSION);
    openChat(SECOND);

    expect(util(["status"], SECOND).stdout).toStartWith(
      'No work is selected in this conversation. Work in this project (space "teamx"):\n' +
        `  spike-billing (record ${record}): at Functional Design\n\n`,
    );
  });

  test("separate new work: the question names the space, and the work lands there", () => {
    cloneOf([["teamx", "spike-billing"]]);
    openChat(SESSION);
    openChat(SECOND);
    const kept = /--request ([0-9a-f]{8})/.exec(String(next(SECOND, ["fix the login page"]).message))?.[1];
    expect(kept).toBeDefined();

    const ask = next(SECOND, ["--request", kept!, "--propose", "bugfix"]);

    expect(ask.ask_type, JSON.stringify(ask)).toBe("new-work-routing");
    expect(String(ask.question)).toContain('1 piece of work in progress in space "teamx" that this chat hasn\'t opened yet');
    const created = util(["intent-create", "--scope", "bugfix", "--request", kept!, "--label", "login-page"], SECOND);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain("(space: teamx)");
  });

  // Finished and archived work counts: the clone opens in its space all the same,
  // and nothing asks about that work before new work goes there.
  for (const [kind, status, row] of [["finished", "Completed", "complete"], ["archived", "Archived", "archived"]]) {
    test(`only ${kind} work in the one named space: the clone opens there, and new work lands there with no question naming the space`, () => {
      const [record] = cloneOf([["teamx", "spike-billing"]]);
      const intents = join(proj, "aidlc", "spaces", "teamx", "intents");
      const state = join(intents, record, "aidlc-state.md");
      writeFileSync(state, readFileSync(state, "utf-8").replace(/^- \*\*Status\*\*:.*$/m, `- **Status**: ${status}`));
      const registry = JSON.parse(readFileSync(join(intents, "intents.json"), "utf-8")) as Array<{ status: string }>;
      registry[0].status = row;
      writeFileSync(join(intents, "intents.json"), `${JSON.stringify(registry, null, 2)}\n`);

      openChat(SESSION);

      expect(spaceCursor()).toBe("teamx");
      expect(util(["status"]).stdout).toStartWith(kind === "finished"
        ? `No work is selected in this conversation. Work in this project (space "teamx"):\n  spike-billing (record ${record}): finished\n\n`
        : "No active AI-DLC workflow found.");
      const kept = /--request ([0-9a-f]{8})/.exec(String(next(SESSION, ["fix the login page"]).message))?.[1];
      expect(kept).toBeDefined();
      const ask = next(SESSION, ["--request", kept!, "--propose", "bugfix"]);
      expect(ask.ask_type, JSON.stringify(ask)).toBe("scope-confirm");
      expect(String(ask.question)).not.toContain("teamx");
      const created = util(["intent-create", "--scope", "bugfix", "--request", kept!, "--label", "login-page"]);
      expect(created.code, created.stderr).toBe(0);
      expect(created.stdout).toContain("(space: teamx)");
    });
  }

  test("two spaces hold work and default holds none: the session start picks neither", () => {
    cloneOf([["teamx", "spike-billing"], ["squad", "fix-login"]]);
    openChat(SESSION);
    expect(spaceCursor()).toBe("default");
  });
});

describe("t2477 the work list of a chat in another space", () => {
  // A clone an earlier version opened: its session start wrote "default".
  function chatInDefault(records: Array<[string, string]>): string[] {
    const dirs = cloneOf(records);
    writeFileSync(join(proj, "aidlc", "active-space"), "default\n", "utf-8");
    openChat(SESSION);
    return dirs;
  }

  test("the heading names the space of the work, and intent <record> takes the chat there", () => {
    const [record] = chatInDefault([["teamx", "spike-billing"]]);

    expect(util(["status"]).stdout).toStartWith(
      'No work is selected in this conversation. Work in this project (space "teamx"):\n' +
        `  spike-billing (record ${record}): at Functional Design\n\n`,
    );
    // Typed in a chat, the command goes through next, which hands the agent the switch.
    const step = next(SESSION, ["intent", record]);
    expect(String(step.message)).toContain(`engine intent ${record}\`, print its output verbatim, then stop.`);
    const switched = util(["intent", record]);
    expect(switched.code, switched.stderr).toBe(0);
    expect(switched.stdout).toBe("Now working on `spike-billing` in space `teamx`.\n");
    expect(spaceCursor()).toBe("teamx");
    expect(readSessionBinding(proj, SESSION)).toMatchObject({ space: "teamx", intent: record });
  });

  test("the way back from another space's work names a record that finds its space again", () => {
    const [team, own] = chatInDefault([["teamx", "spike-billing"], ["default", "build-auth"]]);
    expect(util(["intent", own]).code).toBe(0);

    expect(util(["intent", team]).stdout).toBe(
      `Now working on \`spike-billing\` in space \`teamx\`. You were on \`${own}\`: \`/aidlc intent ${own}\` goes back.\n`,
    );
    expect(util(["intent", own]).stdout).toStartWith("Now working on `build-auth` in space `default`.");
    expect(spaceCursor()).toBe("default");
  });

  // A lead works in the default space; a teammate made and chose a space of their own.
  function chatInItsOwnSpace(): string {
    const [record] = chatInDefault([["default", "spike-billing"]]);
    expect(util(["space-create", "web"]).code).toBe(0);
    expect(util(["space", "web"]).code).toBe(0);
    return record;
  }

  test("a chat in a space of its own with no work: the heading names the default space the work is in", () => {
    const record = chatInItsOwnSpace();
    const row = `  spike-billing (record ${record}): at Functional Design\n\n`;

    expect(util(["status"]).stdout).toStartWith(
      `No work is selected in this conversation. Work in this project (space "default"):\n${row}`,
    );

    writeFileSync(join(proj, "aidlc", "active-space"), "default\n", "utf-8");
    openChat(SECOND);
    expect(util(["status"], SECOND).stdout).toStartWith(`No work is selected in this conversation. Work in this project:\n${row}`);
  });

  test("intent <record> from a space of one's own says that the chat goes to the default space", () => {
    const record = chatInItsOwnSpace();

    const switched = util(["intent", record]);

    expect(switched.code, switched.stderr).toBe(0);
    expect(switched.stdout).toBe("Now working on `spike-billing` in space `default`.\n");
    expect(spaceCursor()).toBe("default");
    expect(readSessionBinding(proj, SESSION)).toMatchObject({ space: "default", intent: record });
    expect(util(["intent", record]).stdout).toBe("Now working on `spike-billing`.\n");
  });

  test("a name no space has, or that two other spaces have, is refused as before", () => {
    chatInDefault([["teamx", "spike-billing"], ["squad", "spike-billing"]]);
    for (const name of ["no-such-work", "spike-billing"]) {
      const res = util(["intent", name]);
      expect(res.code).not.toBe(0);
      expect(`${res.stdout}${res.stderr}`).toContain(`Unknown intent \\"${name}\\" in space \\"default\\"`);
    }
    expect(spaceCursor()).toBe("default");
  });

  test("the archived line stands under the chat's own space, and only where that space shows work", () => {
    const [team, own, old] = chatInDefault([["teamx", "spike-billing"], ["default", "build-auth"], ["default", "old-idea"]]);
    expect(util(["intent", "archive", old]).code).toBe(0);
    const teams = `Work in this project (space "teamx"):\n  spike-billing (record ${team}): at Functional Design\n\n`;

    expect(util(["status"]).stdout).toStartWith(
      'No work is selected in this conversation. Work in this project (space "default"):\n' +
        `  build-auth (record ${own}): at Functional Design\n` +
        "  (1 archived; /aidlc intent list --all shows it)\n" + teams,
    );

    expect(util(["intent", "archive", own]).code).toBe(0);
    expect(util(["status"]).stdout).toStartWith(`No work is selected in this conversation. ${teams}`);
  });
});

describe("t2477 config in a clone", () => {
  function config(dir: string): void {
    const r = Bun.spawnSync({
      cmd: [BUN, join(REPO_ROOT, "core", "tools", "aidlc-init.ts"), "config", "--project-dir", dir,
        "--from", join(REPO_ROOT, "dist-release", "claude"), "--harness", "claude", "--mcp", "none"],
      cwd: dir, stdout: "pipe", stderr: "pipe", env: process.env,
    });
    expect(r.exitCode, `${r.stdout.toString()}${r.stderr.toString()}`).toBe(0);
  }
  const git = (dir: string, args: string[]): void => {
    const r = Bun.spawnSync({ cmd: ["git", "-c", "user.name=lead", "-c", "user.email=lead@example.test", ...args], cwd: dir, stderr: "pipe" });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
  };

  test("config leaves the space to the clone's first chat, which finds the work", () => {
    const [record] = cloneOf([["teamx", "spike-billing"]]);
    config(proj);
    expect(existsSync(join(proj, "aidlc", "active-space"))).toBe(false);

    openChat(SESSION);

    expect(spaceCursor()).toBe("teamx");
    expect(next(SESSION).available_intents).toEqual([record]);
  });

  test("config writes the default space where default holds work, and in a worktree whose main checkout chose a space", () => {
    cloneOf([["teamx", "spike-billing"], ["default", "build-auth"]]);
    config(proj);
    expect(spaceCursor()).toBe("default");
    cleanupTestProject(proj);

    cloneOf([["teamx", "spike-billing"]]);
    git(proj, ["init", "-q", "-b", "main"]);
    git(proj, ["add", "-A"]);
    git(proj, ["commit", "-q", "-m", "work"]);
    writeFileSync(join(proj, "aidlc", "active-space"), "teamx\n", "utf-8");
    const tree = join(proj, "beside");
    git(proj, ["worktree", "add", "-q", "-b", "beside", tree]);
    config(tree);
    expect(readFileSync(join(tree, "aidlc", "active-space"), "utf-8").trim()).toBe("default");
  });
});

describe("t2477 a space this clone's cursor names", () => {
  test("new work goes into the empty space a chat chose, also after another chat moved the cursor", () => {
    cloneOf([["default", "build-auth"]]);
    expect(util(["space-create", "teamb"]).code).toBe(0);
    expect(util(["space", "teamb"]).code).toBe(0);
    expect(util(["space", "default"], SECOND).code).toBe(0);

    const created = util(["intent-create", "--scope", "poc", "--arguments", "try the new parser", "--label", "new-parser"]);

    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain("(space: teamb)");
    expect(readdirSync(join(proj, "aidlc", "spaces", "teamb", "intents")).some((name) => name.endsWith("-new-parser"))).toBe(true);
  });

  test("the cursor's own space wins over another space's work", () => {
    const [team, own] = cloneOf([["teamx", "spike-billing"], ["default", "build-auth"]]);
    writeFileSync(join(proj, "aidlc", "active-space"), "teamx\n", "utf-8");

    expect(util(["status"]).stdout).toStartWith(
      'No work is selected in this conversation. Work in this project (space "teamx"):\n' +
        `  spike-billing (record ${team}): at Functional Design\n` +
        'Work in this project (space "default"):\n' +
        `  build-auth (record ${own}): at Functional Design\n\n`,
    );
    expect(statusAtATerminal()).toStartWith("AI-DLC Workflow Status");
  });
});
