// t241b — OpenCode 2 entry point of the opencode adapter.
//
// The default export carries a V2 `setup(ctx)` beside the V1 `server()`. setup
// drives the same V1 hook map from V2 hooks and events; these tests feed a
// fake V2 context the event shapes recorded live on opencode 2.0.24 and check
// that each reaches the core hook it replaces.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import adapterPlugin, { type V2PluginContext } from "../../harness/opencode/plugin/aidlc-opencode-adapter.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const TEST_AIDLC_COMMAND = [
  process.execPath,
  join(REPO_ROOT, "tests", "harness", "aidlc-hook-driver.ts"),
] as const;
const TEST_ENTRYPOINTS = new Set(["tools/aidlc-orchestrate.ts", "tools/aidlc-state.ts"]);
const scratch: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshProject(): string {
  const root = mkdtempSync(join(tmpdir(), "t241b-opencode-v2-"));
  scratch.push(root);
  mkdirSync(join(root, ".aidlc", "hooks"), { recursive: true });
  mkdirSync(join(root, ".aidlc", "tools"), { recursive: true });
  return root;
}

function writeHook(root: string, name: string, source: string): void {
  const path = join(root, ".aidlc", "hooks", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source, "utf-8");
}

/** A core hook that appends its stdin JSON to `capture` and prints `stdout`. */
function recordingHook(root: string, name: string, capture: string, stdout = ""): void {
  writeHook(
    root,
    name,
    `import { appendFileSync } from "node:fs";
const input = await Bun.stdin.text();
appendFileSync(${JSON.stringify(capture)}, input + "\\n");
${stdout ? `process.stdout.write(${JSON.stringify(stdout)} + "\\n");` : ""}
`,
  );
}

function captured(capture: string): Array<Record<string, unknown>> {
  if (!existsSync(capture)) return [];
  return readFileSync(capture, "utf-8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function waitFor(condition: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the adapter");
    await Bun.sleep(20);
  }
}

type Callback = (event: unknown) => Promise<void> | void;

/** A fake OpenCode 2 plugin context with the domains the adapter uses. */
function fakeContext(directory: string, parentBySession: Record<string, string> = {}, version?: string) {
  const sessionHooks = new Map<string, Callback>();
  const toolHooks = new Map<string, Callback>();
  const shellHooks = new Map<string, Callback>();
  const synthetic: Array<{ sessionID: string; text: string }> = [];
  const queue: Array<{ type: string; data?: Record<string, unknown> }> = [];
  let wake: (() => void) | null = null;
  let processed = 0;
  const ctx: V2PluginContext = {
    ...(version ? { app: { version } } : {}),
    location: { directory },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, ...(parentBySession[sessionID] ? { parentID: parentBySession[sessionID] } : {}) }),
      synthetic: async (input) => {
        synthetic.push(input);
        return {};
      },
      hook: async (name, callback) => {
        sessionHooks.set(name, callback as Callback);
        return {};
      },
    },
    tool: {
      hook: async (name, callback) => {
        toolHooks.set(name, callback as Callback);
        return {};
      },
    },
    shell: {
      hook: async (name, callback) => {
        shellHooks.set(name, callback as Callback);
        return {};
      },
    },
    event: {
      subscribe: ({ signal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            const next = queue.shift();
            if (next) {
              yield next;
              processed++;
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
        },
      }),
    },
  };
  return {
    ctx,
    synthetic,
    prompt: (sessionID: string, text: string) =>
      sessionHooks.get("prompt")!({ sessionID, messageID: "msg_1", prompt: { text, files: [] }, delivery: "steer" }),
    before: (event: Record<string, unknown>) => toolHooks.get("execute.before")!(event),
    after: async (event: Record<string, unknown>) => {
      await toolHooks.get("execute.after")!(event);
    },
    compaction: (sessionID: string) => sessionHooks.get("compaction")!({ sessionID, messages: [] }),
    /** opencode 2 creating a shell; returns the env the command will run with. */
    shell: async (command: string, cwd = directory) => {
      const event = { command, cwd, timeout: 0, shell: "/bin/sh", env: { TERM: "xterm-256color" } as Record<string, string> };
      await shellHooks.get("create.before")!(event);
      return event.env;
    },
    /** Deliver one event and wait until the adapter has handled it. */
    emit: async (type: string, data: Record<string, unknown>) => {
      const target = processed + queue.length + 1;
      queue.push({ type, data });
      wake?.();
      await waitFor(() => processed >= target);
    },
  };
}

async function setup(root: string, parents: Record<string, string> = {}, version?: string) {
  const fake = fakeContext(root, parents, version);
  const stop = await adapterPlugin.setup(fake.ctx, {
    aidlcEntrypoints: TEST_ENTRYPOINTS,
    aidlcCommand: TEST_AIDLC_COMMAND,
  });
  if (stop) cleanups.push(stop);
  return { ...fake, stop: stop ?? (() => {}) };
}

// What OpenCode 2.3 and later answer for every subagent call (seen on 2.4.5):
// the helper's own session, still running.
function subagentCall(id: string, helper: string, agent = "aidlc-product-lead-agent", input: Record<string, unknown> = {}) {
  const text = `The subagent is working in the background (sessionID: ${helper}).`;
  return {
    tool: "subagent",
    sessionID: "ses_main",
    agent: "build",
    id,
    input: { agent, description: "Advisory review", prompt: "Review the requirements", ...input },
    status: "completed",
    result: {
      output: { sessionID: helper, status: "running", output: text },
      content: [{ type: "text", text }],
      metadata: { sessionID: helper, status: "running" },
    },
  };
}

/** Whether `call` is still open after `ms`. */
async function stillPending(call: Promise<unknown>, ms = 1_500): Promise<boolean> {
  return Promise.race([call.then(() => false), Bun.sleep(ms).then(() => true)]);
}

describe("t241b OpenCode 2 entry point", () => {
  test("the module exports one plugin object carrying both hosts' entry points", () => {
    expect(adapterPlugin.id).toBe("aidlc");
    expect(typeof adapterPlugin.setup).toBe("function");
    expect(typeof adapterPlugin.server).toBe("function");
  });

  test("OpenCode 1's partial setup context registers nothing", async () => {
    // OpenCode 1.18 also calls setup() with a context that has no tool or
    // session domain; running there would double every V1 hook.
    const partial = { options: {}, agent: {}, command: {} } as unknown as V2PluginContext;
    expect(await adapterPlugin.setup(partial)).toBeUndefined();
  });

  test("a person's prompt in the main session is recorded as their turn", async () => {
    const root = freshProject();
    const capture = join(root, "human-turn.jsonl");
    writeHook(root, "aidlc-session-start.ts", "await Bun.stdin.text();\n");
    recordingHook(root, "aidlc-record-human-turn.ts", capture);
    const v2 = await setup(root);
    await v2.prompt("ses_main", "approve");
    const turns = captured(capture);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ hook_event_name: "UserPromptSubmit", session_id: "ses_main", prompt: "approve" });
  });

  // OpenCode 2 has no command.execute.before: the prompt hook gets the /aidlc
  // template expanded, with what the person typed after /aidlc in place of
  // $ARGUMENTS and the skill text in place of the shell line (seen live on
  // 2.2.1). The turn is recorded as the line they typed, as on opencode 1, so a
  // typed switch is kept and a bare /aidlc is a command, never a reply.
  test("an /aidlc line is recorded as the person typed it, not as its template", async () => {
    const root = freshProject();
    const capture = join(root, "human-turn.jsonl");
    writeHook(root, "aidlc-session-start.ts", "await Bun.stdin.text();\n");
    recordingHook(root, "aidlc-record-human-turn.ts", capture);
    const template = readFileSync(join(REPO_ROOT, "harness", "opencode", "command", "aidlc.md"), "utf-8")
      .replaceAll("{{INVOKE}}", "bun .aidlc/tools/aidlc.ts");
    mkdirSync(join(root, ".opencode", "command"), { recursive: true });
    writeFileSync(join(root, ".opencode", "command", "aidlc.md"), template, "utf-8");
    const body = template.slice(template.indexOf("\n---\n", 4) + "\n---\n".length);
    const expanded = (args: string) =>
      body.replace("$ARGUMENTS", args).replace(/!`[^`\n]*`/, "---\nname: aidlc\ndescription: AI-DLC\n---\n\n# AI-DLC");
    const v2 = await setup(root);
    await v2.prompt("ses_main", expanded("--review none"));
    await v2.prompt("ses_main", expanded(""));
    await v2.prompt("ses_main", "Follow the steps in the README");
    expect(captured(capture).map((turn) => turn.prompt)).toEqual([
      "/aidlc --review none",
      "/aidlc",
      "Follow the steps in the README",
    ]);
  });

  test("a subagent's prompt is never recorded as a human turn", async () => {
    const root = freshProject();
    const capture = join(root, "human-turn.jsonl");
    writeHook(root, "aidlc-session-start.ts", "await Bun.stdin.text();\n");
    recordingHook(root, "aidlc-record-human-turn.ts", capture);
    // Learned from the session lookup...
    const v2 = await setup(root, { ses_child: "ses_main" });
    await v2.prompt("ses_child", "You are a subagent spawned by another session.\nRead notes.txt");
    // ...and from session.created, before any lookup answers.
    await v2.emit("session.created", { sessionID: "ses_child2", parentID: "ses_main" });
    await v2.prompt("ses_child2", "You are a subagent spawned by another session.\nRead notes.txt");
    expect(captured(capture)).toHaveLength(0);
  });

  test("a shell tool call's command runs as its own chat, a helper's as its owner", async () => {
    // V2's shell event names no session; the shell tool call ahead of it does.
    const root = freshProject();
    const v2 = await setup(root, { ses_a_helper: "ses_a" });
    const owned = { AIDLC_SESSION_OVERRIDE: "ses_a", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" };
    await v2.before({ tool: "shell", sessionID: "ses_b", agent: "build", id: "call_b", input: { command: "ls" } });
    await v2.before({ tool: "shell", sessionID: "ses_a_helper", agent: "explore", id: "call_h", input: { command: "ls" } });
    // Same command from two chats: each shell takes the oldest waiting call.
    expect(await v2.shell("ls")).toMatchObject({ AIDLC_SESSION_OVERRIDE: "ses_b", AIDLC_SESSION_OVERRIDE_SOURCE: "payload" });
    expect(await v2.shell("ls")).toMatchObject(owned);
    expect((await v2.shell("ls")).AIDLC_SESSION_OVERRIDE).toBeUndefined();
  });

  test("a command typed in opencode's terminal, or a refused call, names no chat", async () => {
    const root = freshProject();
    const v2 = await setup(root);
    expect(await v2.shell("git status")).toEqual({ TERM: "xterm-256color" });
    // A call that ended without a shell must not name a later terminal command.
    await v2.before({ tool: "shell", sessionID: "ses_a", agent: "build", id: "call_x", input: { command: "make" } });
    await v2.after({ tool: "shell", sessionID: "ses_a", id: "call_x", input: { command: "make" }, status: "error" });
    expect((await v2.shell("make")).AIDLC_SESSION_OVERRIDE).toBeUndefined();
  });

  test("V2 tool names reach the V1 checks: a compound shell command is refused", async () => {
    const root = freshProject();
    const v2 = await setup(root);
    await expect(
      v2.before({
        tool: "shell",
        sessionID: "ses_main",
        agent: "build",
        id: "call_1",
        input: { command: "bun .aidlc/tools/aidlc-state.ts approve && echo done" },
      }),
    ).rejects.toThrow(/AIDLC bash permission allows one direct invocation/);
    // Unrelated shell commands still run.
    await v2.before({ tool: "shell", sessionID: "ses_main", agent: "build", id: "call_2", input: { command: "echo hi" } });
  });

  test("a plugin tool engine plugin sync wrote runs, and its record still decides the rest", async () => {
    const root = freshProject();
    const tool = join(root, ".aidlc", "tools", "sample-tools-target.ts");
    writeFileSync(tool, 'console.log("apply");\n');
    const dataDir = join(root, ".aidlc", "tools", "data");
    mkdirSync(dataDir, { recursive: true });
    const record = join(dataDir, "plugin-owned-sample-tools.json");
    const writeRecord = () =>
      writeFileSync(
        record,
        JSON.stringify({
          schemaVersion: 1,
          name: "sample-tools",
          files: [{
            path: ".aidlc/tools/sample-tools-target.ts",
            sha256: `sha256:${createHash("sha256").update(readFileSync(tool)).digest("hex")}`,
          }],
        }),
      );
    writeRecord();
    const v2 = await setup(root);
    const shell = (id: string, command: string) =>
      v2.before({ tool: "shell", sessionID: "ses_main", agent: "build", id, input: { command } });
    const applied = "bun .aidlc/tools/sample-tools-target.ts apply --record r";
    const oneCommand =
      "AIDLC bash permission allows one direct invocation of an .aidlc tool or hook only. " +
      "Use an unchanged .aidlc entrypoint without chaining, redirection, expansion, or command substitution.";
    const notInstalled = (path: string) =>
      `${path} is not an installed AI-DLC or plugin file, so it was not run. Run a shipped tool, or run ` +
      "`bun .aidlc/tools/aidlc.ts engine plugin sync --plugin-root <plugin's folder>` to install the plugin's tools.";
    await shell("call_ok", applied);
    await expect(shell("call_chain", `${applied} && echo done`)).rejects.toThrow(new Error(oneCommand));
    await expect(shell("call_redirect", `${applied} > out.json`)).rejects.toThrow(new Error(oneCommand));
    writeFileSync(join(root, ".aidlc", "tools", "sample-tools-extra.ts"), 'console.log("hand");\n');
    await expect(shell("call_hand_written", "bun .aidlc/tools/sample-tools-extra.ts apply")).rejects.toThrow(
      new Error(notInstalled(".aidlc/tools/sample-tools-extra.ts")),
    );
    writeFileSync(tool, 'console.log("edited");\n');
    await expect(shell("call_edited", applied)).rejects.toThrow(
      new Error(
        ".aidlc/tools/sample-tools-target.ts has changed since the plugin sync installed it, so it was not run. " +
          "To keep the change, move the file somewhere else, then run " +
          "`bun .aidlc/tools/aidlc.ts engine plugin sync --plugin-root <sample-tools's folder>` again; " +
          "it puts the plugin's own version back.",
      ),
    );
    rmSync(tool, { force: true });
    await expect(shell("call_moved_away", applied)).rejects.toThrow(
      new Error(notInstalled(".aidlc/tools/sample-tools-target.ts")),
    );
    writeFileSync(tool, 'console.log("edited");\n');
    rmSync(record, { force: true });
    await expect(shell("call_unrecorded", applied)).rejects.toThrow(
      new Error(notInstalled(".aidlc/tools/sample-tools-target.ts")),
    );
  });

  // A synced tool in a checkout that writes CRLF (Git for Windows' default): the
  // record holds the committed text, as the sync wrote it.
  async function crlfSyncedTool(committed: Buffer): Promise<void> {
    const root = freshProject();
    const tools = join(root, ".aidlc", "tools");
    writeFileSync(
      join(tools, "sample-tools-target.ts"),
      Buffer.from(committed.toString("latin1").replaceAll("\n", "\r\n"), "latin1"),
    );
    mkdirSync(join(tools, "data"), { recursive: true });
    writeFileSync(
      join(tools, "data", "plugin-owned-sample-tools.json"),
      JSON.stringify({
        schemaVersion: 1,
        name: "sample-tools",
        files: [{
          path: ".aidlc/tools/sample-tools-target.ts",
          sha256: `sha256:${createHash("sha256").update(committed).digest("hex")}`,
        }],
      }),
    );
    const v2 = await setup(root);
    await v2.before({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_crlf",
      input: { command: "bun .aidlc/tools/sample-tools-target.ts apply" },
    });
  }

  test("a synced plugin tool checked out with CRLF runs", async () => {
    await crlfSyncedTool(Buffer.from('console.log("apply");\n'));
  });

  test("a synced plugin tool checked out with CRLF runs when its text is not UTF-8", async () => {
    await crlfSyncedTool(Buffer.from('// caf\xe9\nconsole.log("apply");\n', "latin1"));
  });

  test("a subagent dispatch gets the stage-rules rewrite in its input", async () => {
    const root = freshProject();
    const capture = join(root, "dispatch.jsonl");
    const rewritten = { agent: "aidlc-developer-agent", description: "d", prompt: "RULES + original" };
    recordingHook(
      root,
      "aidlc-deliver-stage-rules.ts",
      capture,
      JSON.stringify({ hookSpecificOutput: { updatedInput: rewritten } }),
    );
    for (const hook of ["aidlc-plan-approval-guard.ts", "aidlc-reviewer-scope.ts"]) {
      writeHook(root, hook, "await Bun.stdin.text();\n");
    }
    const v2 = await setup(root);
    const event = {
      tool: "subagent",
      sessionID: "ses_main",
      agent: "build",
      id: "call_task",
      input: { agent: "aidlc-developer-agent", description: "d", prompt: "original" },
    };
    await v2.before(event);
    expect(captured(capture)[0]).toMatchObject({ tool_name: "task", tool_input: { agent: "aidlc-developer-agent" } });
    expect(event.input).toEqual(rewritten);
  });

  test("the calling agent named by the V2 tool event scopes a reviewer's reads", async () => {
    const root = freshProject();
    const capture = join(root, "scope.jsonl");
    recordingHook(root, "aidlc-reviewer-scope.ts", capture);
    const v2 = await setup(root, { ses_review: "ses_main" });
    await v2.before({
      tool: "read",
      sessionID: "ses_review",
      agent: "aidlc-architecture-reviewer-agent",
      id: "call_read",
      input: { path: "src/a.ts" },
    });
    expect(captured(capture)[0]).toMatchObject({
      session_id: "ses_main",
      tool_name: "Read",
      tool_input: { file_path: "src/a.ts" },
      agent_type: "aidlc-architecture-reviewer-agent",
    });
  });

  test("a completed write is audited with its absolute path; a failed one is not", async () => {
    const root = freshProject();
    const audit = join(root, "audit.jsonl");
    recordingHook(root, "aidlc-write-audit-log.ts", audit);
    writeHook(root, "aidlc-run-sensors.ts", "await Bun.stdin.text();\n");
    const v2 = await setup(root);
    await v2.after({ tool: "write", sessionID: "ses_main", id: "w1", input: { path: "notes.txt", content: "x" }, status: "completed", result: {} });
    await v2.after({ tool: "edit", sessionID: "ses_main", id: "w2", input: { path: "other.txt" }, status: "error" });
    const calls = captured(audit);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ tool_name: "Write", tool_input: { file_path: join(root, "notes.txt") } });
  });

  test("a finished shell call forwards its output to the stage-graph hook", async () => {
    const root = freshProject();
    const capture = join(root, "graph.jsonl");
    recordingHook(root, "aidlc-rebuild-stage-graph.ts", capture);
    const v2 = await setup(root);
    await v2.after({
      tool: "shell",
      sessionID: "ses_main",
      id: "s1",
      input: { command: "echo probe-ok" },
      status: "completed",
      result: { output: { exit: 0, output: "probe-ok\n" }, content: [{ type: "text", text: "probe-ok\n" }] },
    });
    expect(captured(capture)[0]).toMatchObject({
      tool_name: "Bash",
      tool_input: { command: "echo probe-ok" },
      session_id: "ses_main",
      tool_response: "probe-ok\n",
    });
  });

  test("compaction runs the state check for the compacting session", async () => {
    const root = freshProject();
    const capture = join(root, "compact.jsonl");
    recordingHook(root, "aidlc-validate-state.ts", capture);
    const v2 = await setup(root);
    await v2.compaction("ses_main");
    expect(captured(capture)[0]).toMatchObject({ hook_event_name: "PreCompact", session_id: "ses_main" });
  });

  function nudgingProject(): { root: string; stops: string } {
    const root = freshProject();
    const stops = join(root, "stop.jsonl");
    writeHook(root, "aidlc-session-start.ts", "await Bun.stdin.text();\n");
    writeHook(root, "aidlc-record-human-turn.ts", "await Bun.stdin.text();\n");
    recordingHook(root, "aidlc-continue-workflow.ts", stops, JSON.stringify({ decision: "block", reason: "continue the stage" }));
    return { root, stops };
  }

  test("the end of a turn runs the Stop hook and nudges through a synthetic message", async () => {
    const { root, stops } = nudgingProject();
    const v2 = await setup(root);
    await v2.prompt("ses_main", "start");
    await v2.emit("session.execution.succeeded", { sessionID: "ses_main" });
    expect(captured(stops)[0]).toMatchObject({ hook_event_name: "Stop", session_id: "ses_main" });
    expect(v2.synthetic).toHaveLength(1);
    expect(v2.synthetic[0].sessionID).toBe("ses_main");
    expect(v2.synthetic[0].text).toContain("continue the stage");
  });

  test("after the person stops a turn, no nudge follows until they write again", async () => {
    const { root, stops } = nudgingProject();
    const v2 = await setup(root);
    await v2.prompt("ses_main", "start");
    await v2.emit("session.execution.interrupted", { sessionID: "ses_main" });
    await v2.emit("session.execution.succeeded", { sessionID: "ses_main" });
    expect(captured(stops)).toHaveLength(0);
    expect(v2.synthetic).toHaveLength(0);
    await v2.prompt("ses_main", "go on");
    await v2.emit("session.execution.succeeded", { sessionID: "ses_main" });
    expect(v2.synthetic).toHaveLength(1);
  });

  test("after the person rejects a permission, no nudge follows until they write again", async () => {
    const { root } = nudgingProject();
    const v2 = await setup(root);
    await v2.prompt("ses_main", "start");
    await v2.emit("permission.replied", { sessionID: "ses_main", requestID: "per_1", reply: "reject" });
    await v2.emit("session.execution.succeeded", { sessionID: "ses_main" });
    expect(v2.synthetic).toHaveLength(0);
  });

  test("a subagent's finished execution sends no nudge", async () => {
    const { root, stops } = nudgingProject();
    const v2 = await setup(root, { ses_child: "ses_main" });
    await v2.prompt("ses_main", "start");
    await v2.emit("session.execution.succeeded", { sessionID: "ses_child" });
    expect(captured(stops)).toHaveLength(0);
    expect(v2.synthetic).toHaveLength(0);
  });

  // On OpenCode 2.3 and later a subagent call answers at once while its helper
  // works on. The conductor gets the call back, and AI-DLC records the helper's
  // finish, only when the helper's own session has ended.
  test("a subagent call that comes back while its helper still works is held until the helper ends", async () => {
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    const v2 = await setup(root);
    await v2.emit("session.created", { sessionID: "ses_helper", parentID: "ses_main" });
    const call = v2.after(subagentCall("call_review", "ses_helper"));
    expect(await stillPending(call)).toBe(true);
    expect(captured(capture)).toHaveLength(0);
    await v2.emit("session.execution.succeeded", { sessionID: "ses_helper" });
    await call;
    expect(captured(capture)).toEqual([
      expect.objectContaining({
        hook_event_name: "SubagentStop",
        session_id: "ses_main",
        agent_type: "aidlc-product-lead-agent",
        agent_id: "call_review",
      }),
    ]);
  });

  test("the finish is recorded with what the helper left, not what was there at the dispatch", async () => {
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    const review = join(root, "review.md");
    writeHook(
      root,
      "aidlc-log-subagent.ts",
      `import { appendFileSync, existsSync } from "node:fs";
const input = JSON.parse(await Bun.stdin.text());
appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ ...input, review_on_disk: existsSync(${JSON.stringify(review)}) }) + "\\n");
`,
    );
    const v2 = await setup(root);
    const call = v2.after(subagentCall("call_review", "ses_helper"));
    await stillPending(call);
    // The reviewer writes its review while the conductor's call is out.
    writeFileSync(review, "**Reviewer:** aidlc-product-lead-agent\n", "utf-8");
    await v2.emit("session.execution.succeeded", { sessionID: "ses_helper" });
    await call;
    expect(captured(capture)).toEqual([expect.objectContaining({ hook_event_name: "SubagentStop", review_on_disk: true })]);
  });

  test("a helper that fails or is stopped ends the wait too", async () => {
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    const v2 = await setup(root);
    const failed = v2.after(subagentCall("call_a", "ses_a"));
    const stopped = v2.after(subagentCall("call_b", "ses_b", "aidlc-developer-agent"));
    expect(await stillPending(Promise.race([failed, stopped]))).toBe(true);
    await v2.emit("session.execution.failed", { sessionID: "ses_a" });
    await failed;
    expect(await stillPending(stopped, 300)).toBe(true);
    await v2.emit("session.execution.interrupted", { sessionID: "ses_b" });
    await stopped;
    expect(captured(capture).map((stop) => stop.agent_id)).toEqual(["call_a", "call_b"]);
  });

  test("a follow-up to a helper that finished before waits for its new round", async () => {
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    writeHook(root, "aidlc-deliver-stage-rules.ts", "await Bun.stdin.text();\n");
    const v2 = await setup(root);
    const first = v2.after(subagentCall("call_1", "ses_helper"));
    await v2.emit("session.execution.succeeded", { sessionID: "ses_helper" });
    await first;
    const followUp = subagentCall("call_2", "ses_helper", "aidlc-product-lead-agent", { sessionID: "ses_helper" });
    await v2.before(followUp);
    const second = v2.after(followUp);
    expect(await stillPending(second)).toBe(true);
    await v2.emit("session.execution.succeeded", { sessionID: "ses_helper" });
    await second;
    expect(captured(capture).map((stop) => stop.agent_id)).toEqual(["call_1", "call_2"]);
  });

  test("when the plugin unloads, a held call is let go and no finish is recorded", async () => {
    // Nobody saw the helper end, so the record keeps it as sent and not back.
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    const v2 = await setup(root);
    const call = v2.after(subagentCall("call_review", "ses_helper"));
    expect(await stillPending(call)).toBe(true);
    v2.stop();
    await call;
    expect(captured(capture)).toHaveLength(0);
  });

  // Each of these answers at once, with the finish recorded then. The window is
  // the hook subprocess's own run, slower on a loaded runner; a call that
  // returns ends the race at once, so a longer window costs a passing case nothing.
  const AT_ONCE_MS = 5_000;
  async function finishedAtOnce(call: Record<string, unknown>, parents: Record<string, string> = {}, version?: string) {
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    const v2 = await setup(root, parents, version);
    return { v2, capture, returned: !(await stillPending(v2.after(call), AT_ONCE_MS)) };
  }

  test("a subagent call that returns completed records the finish at once", async () => {
    // OpenCode 2.0 to 2.2 run a helper in the foreground: the call returns when it ends.
    const text = '<subagent sessionID="ses_helper" state="completed">\nDone.\n</subagent>';
    const { capture, returned } = await finishedAtOnce({
      ...subagentCall("call_review", "ses_helper"),
      result: {
        output: { sessionID: "ses_helper", status: "completed", output: "Done." },
        content: [{ type: "text", text }],
        metadata: { sessionID: "ses_helper", status: "completed" },
      },
    });
    expect(returned).toBe(true);
    expect(captured(capture)).toEqual([expect.objectContaining({ hook_event_name: "SubagentStop", agent_id: "call_review" })]);
  });

  test("a failed subagent call still records the finish", async () => {
    const { capture, returned } = await finishedAtOnce({
      ...subagentCall("call_review", "ses_helper"),
      status: "error",
      result: undefined,
      error: { message: "Unknown agent" },
    });
    expect(returned).toBe(true);
    expect(captured(capture)).toEqual([expect.objectContaining({ hook_event_name: "SubagentStop", agent_id: "call_review" })]);
  });

  test("on OpenCode 2.0 to 2.2 a call that returns running is not held", async () => {
    // There a running helper is one sent to the background on purpose.
    const { capture, returned } = await finishedAtOnce(subagentCall("call_review", "ses_helper"), {}, "2.2.7");
    expect(returned).toBe(true);
    expect(captured(capture)).toHaveLength(1);
  });

  test("on OpenCode 2.10 a call that returns running is held", async () => {
    // The 2.0 to 2.2 rule must not read 2.10 as 2.1.
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    const v2 = await setup(root, {}, "2.10.0");
    const call = v2.after(subagentCall("call_review", "ses_helper"));
    expect(await stillPending(call)).toBe(true);
    await v2.emit("session.execution.succeeded", { sessionID: "ses_helper" });
    await call;
    expect(captured(capture)).toHaveLength(1);
  });

  test("a helper that is not AI-DLC's is not held", async () => {
    const { capture, returned } = await finishedAtOnce(subagentCall("call_explore", "ses_helper", "general"));
    expect(returned).toBe(true);
    expect(captured(capture)).toEqual([expect.objectContaining({ agent_type: "general" })]);
  });

  test("a helper that has already ended when its call returns is not waited for", async () => {
    const root = freshProject();
    const capture = join(root, "subagent.jsonl");
    recordingHook(root, "aidlc-log-subagent.ts", capture);
    const v2 = await setup(root);
    await v2.emit("session.created", { sessionID: "ses_helper", parentID: "ses_main" });
    await v2.emit("session.execution.succeeded", { sessionID: "ses_helper" });
    expect(await stillPending(v2.after(subagentCall("call_review", "ses_helper")), AT_ONCE_MS)).toBe(false);
    expect(captured(capture)).toHaveLength(1);
  });
});

