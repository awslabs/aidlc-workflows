// covers: function:rulesHeldByChat, function:includeHoldsRules, function:rulesHeldAsLoaded, function:recordRulesLoad, function:noteRulesDelivered, function:clearRulesDelivered, function:noteKiroIdeTurn, function:kiroIdeSteering, function:refreshKiroIdeSteering, function:trackedKiroIdeSteeringAsk, subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:continue
//
// #2023: every `next` sent the stage's whole rule bundle again (17 KB with the
// shipped memory, 34 KB in three tool results with a grown team.md), so a long
// Construction run filled the chat with copies. A `next` now sends a short
// `rules_held` pointer instead of the text, but only where the chat provably
// holds that exact text, and the full text everywhere else:
//
//   - Kiro CLI and opencode put the memory files in context on every request
//     (live: an edit is seen at once and survives a compaction), so the pointer
//     needs only the host's own include to cover the stage's files.
//   - On opencode the stage-rules hook reads the same include before it adds
//     the rules to a helper's start: none where the include covers them, the
//     copy where it does not; Kiro CLI's hook output keeps the copy.
//   - On every tool, a chat's first step, and a step whose bundle differs from
//     the one this chat's last step named, gets the text once, so the rules are
//     in front of the agent (live on Kiro IDE, an agent in a new chat that held
//     the rules in its steering once ignored a team rule on a pointer step).
//   - A pointer step says in one sentence where its rules are, so it works with
//     no skill loaded.
//   - Claude Code loads them at startup, resume, clear, compact and fork, but
//     not after a mid-chat edit, so the pointer needs the hashes the session
//     start recorded for this chat to match the files now. A resume after an
//     edit may leave older copies of that file in the chat; a fork proves
//     nothing: full text.
//   - Where only some files of the bundle are proven (Claude Code, Kiro IDE), a
//     step carries the text of the others and points at the rest (#4778): one
//     edited team.md no longer brings back every rule file on every step.
//   - An agent Claude Code starts holds the memory as its chat last loaded it
//     (live on 2.1.278 and 2.1.346, after a compaction too), and Claude Code
//     saves an agent's start context over 10,000 characters to a file the agent
//     may never open. So when the stage's rules would not fit, the stage-rules
//     hook leaves out the files the same proof says the chat loaded, names them,
//     and hands the rest whole; rules that fit go whole.
//   - Codex has no include: the pointer needs this thread to have been given
//     the bundle, with no session start or compaction since, and no compaction
//     in its rollout after it.
//   - Kiro IDE (and Kiro CLI v3 on the same files) keeps the always-included
//     steering file a chat captured when it started, through summaries and
//     reloads, never a mid-chat edit (live on 1.2.4). AI-DLC writes the memory
//     text into that gitignored file, so the pointer needs the chat's session
//     start to have found it current and unchanged since. Kiro IDE's shell has
//     no chat id, so every chat with an open turn must hold the same file.
//   - Cursor and Copilot, and every missing signal: full text.
//   - AI-DLC's own rules for every agent (the stage protocol's section a step
//     hands first) count as held only where the chat's include reads the
//     engine's copy of org.md, which starts with them, as they are now: an
//     include of the memory files themselves, or a copy the session start could
//     not write, holds org.md without them, and an update that changes them
//     sends the text again.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_RULES_HEADING,
  agentRulesLabel,
  agentRulesText,
  carriedAgentRulesText,
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seededStateFile,
} from "../harness/fixtures.ts";
import { validateDirective } from "../../core/tools/aidlc-directive.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

setDefaultTimeout(120_000);

const STATE_FIXTURE = join(FIXTURES_DIR, "state-brownfield-feature.md");
const STAGE_LINE = /^- \[[ x-]\] ([a-z0-9-]+) \u2014 EXECUTE$/gm;
const STAGE = "requirements-analysis";
// Host identity variables a test inherits from the shell that runs it.
const HOST_ENV = [
  "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PROJECT_DIR", "KIRO_SESSION_ID", "OPENCODE",
  "CODEX_THREAD_ID", "CODEX_SESSION_ID", "AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE",
  "AIDLC_PROJECT_DIR", "AIDLC_HARNESS_NAME", "AIDLC_HARNESS_DIR", "AIDLC_RUNTIME_ROOT",
  "AIDLC_RUNTIME_HARNESS_ROOT", "AIDLC_COMPILED_EXECUTABLE", "AIDLC_STOP_HOOK_PROBE",
];

type Printed = {
  kind: string;
  narration?: string;
  lead_persona?: { path: string; text: string };
  conductor_persona?: string;
  receipt?: string;
  rules_content?: Array<{ path: string; text: string }>;
  rules_held?: string;
  rules_held_note?: string;
  rules_in_context?: string[];
  bundle?: string;
};

const projects: string[] = [];
afterAll(() => {
  for (const proj of projects) cleanupTestProject(proj);
});

const FIXTURE_STATE = readFileSync(STATE_FIXTURE, "utf-8");
const FIXTURE_STAGES = [...FIXTURE_STATE.matchAll(STAGE_LINE)].map((match) => match[1] ?? "");

function stateAt(stage: string): string {
  const at = FIXTURE_STAGES.indexOf(stage);
  return FIXTURE_STATE
    .replace(/^(- \*\*Current Stage\*\*: ).*$/m, `$1${stage}`)
    .replace(/^(- \*\*In Progress\*\*: ).*$/m, `$1${stage}`)
    .replace(STAGE_LINE, (line, slug: string) => {
      const index = FIXTURE_STAGES.indexOf(slug);
      const mark = index < at ? "x" : index === at ? "-" : " ";
      return line.replace(/^- \[[ x-]\]/, `- [${mark}]`);
    });
}

const HARNESS_DIR: Record<string, string> = {
  claude: ".claude",
  kiro: ".kiro",
  "kiro-ide": ".kiro",
  codex: ".codex",
  opencode: ".aidlc",
  copilot: ".aidlc",
  cursor: ".cursor",
};

// A project as a configured install leaves it: the first session start writes
// AI-DLC's root parts (a file the host may already have read, so that chat gets
// the full text), and every later one finds them in place.
async function projectFor(harness: string): Promise<string> {
  const proj = copiedProject(harness);
  await sessionStart(proj, harness, randomUUID(), "startup");
  return proj;
}

function copiedProject(harness: string): string {
  const root = join(REPO_ROOT, "dist", harness);
  const proj = createTestProject();
  projects.push(proj);
  cpSync(join(root, HARNESS_DIR[harness]), join(proj, HARNESS_DIR[harness]), { recursive: true });
  cpSync(join(root, "aidlc"), join(proj, "aidlc"), { recursive: true });
  for (const file of ["opencode.json"]) {
    try {
      cpSync(join(root, file), join(proj, file));
    } catch {
      // only opencode ships it
    }
  }
  writeFileSync(seededStateFile(proj), stateAt(STAGE), "utf-8");
  return proj;
}

// A copy set up as the guide says, before its first chat: the project's own
// config from the copy runtime. `before` runs first (a release copy runtime
// ships no team.md or project.md; the first /aidlc writes them).
function configuredProject(harness: string, before?: (proj: string) => void): string {
  const proj = copiedProject(harness);
  before?.(proj);
  const machine = mkdtempSync(join(realpathSync(tmpdir()), "aidlc-t-rules-machine-"));
  projects.push(machine);
  const config = spawnSync(process.execPath, [
    join(proj, HARNESS_DIR[harness], "tools", "aidlc.ts"),
    "config", "--from", join(REPO_ROOT, "dist", harness), "--harness", typedHarnessName(harness), "--yes",
  ], {
    cwd: proj,
    encoding: "utf-8",
    env: { ...childEnv({}), AIDLC_INSTALL_ROOT: join(machine, "share", "aidlc"), AIDLC_BIN_DIR: join(machine, "bin") },
  });
  expect(config.status, `${config.stdout}${config.stderr}`).toBe(0);
  return proj;
}

function memoryFile(proj: string, name: string): string {
  return join(proj, "aidlc", "spaces", "default", "memory", name);
}

// The release copy runtime has no team.md or project.md; the first /aidlc
// writes the shipped templates, which carry no rule of their own.
function withoutTeamFiles(proj: string): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of ["team.md", "project.md"]) {
    kept[name] = readFileSync(memoryFile(proj, name), "utf-8");
    rmSync(memoryFile(proj, name));
  }
  return kept;
}

function writeBack(proj: string, kept: Record<string, string>): void {
  for (const [name, text] of Object.entries(kept)) writeFileSync(memoryFile(proj, name), text);
}

// A team practice the stage's rules now carry (substantive, so it is in the bundle).
function editTeam(proj: string, line: string): void {
  appendFileSync(memoryFile(proj, "team.md"), `\n- ${line}\n`);
}

// An update that rewords AI-DLC's own rules for every agent: the project's
// installed stage protocol, which the engine reads them from.
const REWORDED = "says the project works that way, in its own words.";
function editAgentRules(proj: string, harness: string): void {
  const path = join(proj, HARNESS_DIR[harness], "aidlc-common", "protocols", "stage-protocol.md");
  const before = readFileSync(path, "utf-8");
  expect(before, "the installed stage protocol holds AI-DLC's own rules").toContain(`\n${AGENT_RULES_HEADING}\n`);
  writeFileSync(path, before.replace("says the project works that way.", REWORDED));
  expect(readFileSync(path, "utf-8")).toContain(REWORDED);
}

// A named chat id is the host's own (as a hook payload or the Codex shell
// gives it), so it wins over the process tree, which every chat started in this
// test shares.
function childEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of HOST_ENV) delete env[key];
  return {
    ...env,
    ...(extra.AIDLC_SESSION_OVERRIDE ? { AIDLC_SESSION_OVERRIDE_SOURCE: "payload" } : {}),
    ...extra,
  };
}

async function run(
  proj: string,
  argv: string[],
  extra: Record<string, string>,
  stdin = "",
): Promise<string> {
  const child = Bun.spawn(argv, {
    cwd: proj,
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv(extra),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, `${argv.join(" ")}: ${stderr}`).toBe(0);
  return stdout;
}

// The session start a host runs, through the same dispatcher its hook config names.
async function sessionStart(
  proj: string,
  harness: string,
  sessionId: string,
  source: string,
  extra: Record<string, string> = {},
): Promise<void> {
  const tools = join(proj, HARNESS_DIR[harness], "tools", "aidlc.ts");
  if (harness === "codex") {
    await run(proj, [process.execPath, tools, "engine", "adapter", "codex", "session-start"], extra, JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: sessionId,
      source,
      ...(extra.TRANSCRIPT ? { transcript_path: extra.TRANSCRIPT } : {}),
    }));
    return;
  }
  await run(proj, [process.execPath, tools, "engine", "hook", "session-start"], {
    ...(harness === "claude" ? { CLAUDE_PROJECT_DIR: proj } : {}),
    ...extra,
  }, JSON.stringify({ hook_event_name: "SessionStart", session_id: sessionId, source, cwd: proj }));
}

async function preCompact(proj: string, harness: string, sessionId: string): Promise<void> {
  const tools = join(proj, HARNESS_DIR[harness], "tools", "aidlc.ts");
  const argv = harness === "codex"
    ? [process.execPath, tools, "engine", "adapter", "codex", "validate-state"]
    : [process.execPath, tools, "engine", "hook", "validate-state"];
  await run(proj, argv, {}, JSON.stringify({ hook_event_name: "PreCompact", session_id: sessionId, trigger: "manual" }));
}

// One `next` as the agent runs it, then `continue <receipt>` for every part.
// Returns every printed directive and the bytes the chat received.
// Codex records each command's output in the thread's rollout, as it showed
// it to the model: `cut` keeps the head and tail of every rule text and drops
// the middle, as Codex does when the model asks for a small output budget.
type Rollout = { path: string; cut?: boolean };

function recordOutput(rollout: Rollout, stdout: string): void {
  let shown = stdout;
  if (rollout.cut) {
    const directive = JSON.parse(stdout) as Printed;
    for (const rule of directive.rules_content ?? []) {
      rule.text = `${rule.text.slice(0, 40)}\n...3071 tokens truncated...\n${rule.text.slice(-40)}`;
    }
    shown = `Warning: truncated output (original token count: 5071)\n${JSON.stringify(directive)}`;
  }
  appendFileSync(rollout.path, `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: "response_item",
    payload: { type: "function_call_output", output: `Process exited with code 0\nOutput:\n${shown}` },
  })}\n`);
}

function recordCompaction(rollout: Rollout, at: Date): void {
  appendFileSync(rollout.path, `${JSON.stringify({ timestamp: at.toISOString(), type: "compacted", payload: { message: "" } })}\n`);
}

async function next(
  proj: string,
  harness: string,
  env: Record<string, string>,
  rollout?: Rollout,
): Promise<{ results: Printed[]; bytes: number; final: Printed }> {
  const engine = join(proj, HARNESS_DIR[harness], "tools", "aidlc-orchestrate.ts");
  const results: Printed[] = [];
  let bytes = 0;
  let args = ["next"];
  for (let hop = 0; hop < 10; hop++) {
    const stdout = await run(proj, [process.execPath, engine, ...args], env);
    if (rollout) recordOutput(rollout, stdout);
    bytes += Buffer.byteLength(stdout, "utf-8");
    const directive = JSON.parse(stdout) as Printed;
    results.push(directive);
    if (directive.kind !== "load-steering") return { results, bytes, final: directive };
    args = ["continue", directive.receipt ?? ""];
  }
  throw new Error("rules did not reach run-stage in 10 hops");
}

// What a step printed besides the lead's persona, which rides every stage step
// the lead works (its file was read at every stage before): the rules are what
// a pointer leaves out.
function bytesBesidePersona(delivery: { bytes: number; final: Printed }): number {
  const persona = delivery.final.lead_persona;
  return delivery.bytes - (persona === undefined ? 0 : Buffer.byteLength(JSON.stringify(persona), "utf-8"));
}

function sentInFull(delivery: { results: Printed[]; final: Printed }): boolean {
  return delivery.final.kind === "run-stage" &&
    delivery.final.rules_held === undefined &&
    (delivery.results.length > 1 || (delivery.final.rules_content?.length ?? 0) > 0);
}

const POINTER_NOTE =
  "This step's rules are the AI-DLC memory text already in your context; apply them to every file you write in this step.";

// Whether a helper's start, as the stage-rules hook leaves it for the tool's
// adapter (with the adapter's environment), carries the stage's rules.
async function helperStartRules(proj: string, harness: string, sessionId: string | undefined): Promise<boolean> {
  const tools = join(proj, HARNESS_DIR[harness], "tools", "aidlc.ts");
  const stdout = await run(proj, [process.execPath, tools, "engine", "hook", "deliver-stage-rules"], {
    AIDLC_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: HARNESS_DIR[harness], AIDLC_HARNESS_NAME: harness,
  }, JSON.stringify({
    hook_event_name: "PreToolUse",
    ...(sessionId ? { session_id: sessionId } : {}),
    tool_name: "task",
    tool_input: { subagent_type: "aidlc-product-agent", prompt: `Run the ${STAGE} stage.` },
    cwd: proj,
  }));
  if (!stdout.trim()) return false;
  const prompt = (JSON.parse(stdout) as { hookSpecificOutput?: { updatedInput?: { prompt?: string } } })
    .hookSpecificOutput?.updatedInput?.prompt ?? "";
  return prompt.includes("AIDLC_DISPATCH_RULES_BEGIN");
}

// What an AI-DLC agent Claude Code starts in chat `sessionId` is handed as it
// starts (SubagentStart, through the dispatcher its hook config names).
async function agentStart(proj: string, sessionId: string | undefined, agent = "aidlc-product-lead-agent"): Promise<string> {
  const stdout = await run(proj, [process.execPath, join(proj, ".claude", "tools", "aidlc.ts"), "engine", "hook", "deliver-stage-rules"], {
    CLAUDE_PROJECT_DIR: proj,
  }, JSON.stringify({
    hook_event_name: "SubagentStart",
    ...(sessionId ? { session_id: sessionId } : {}),
    agent_id: "agent-1",
    agent_type: agent,
    cwd: proj,
  }));
  if (!stdout.trim()) return "";
  return String((JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } })
    .hookSpecificOutput?.additionalContext ?? "");
}

// Claude Code shows a hook's context whole up to 10,000 characters.
const INLINE_MAX = 10_000;
const READ_LEAD = "If this text was saved to a file instead of shown here in full, read that whole file before you start";
const HELD_LINE = "These files are this stage's rules too; their text is already in your project instructions: ";
const ORG = "aidlc/spaces/default/memory/org.md";
const TEAM = "aidlc/spaces/default/memory/team.md";
const INCEPTION = "aidlc/spaces/default/memory/phases/inception.md";
// AI-DLC's own rules for every agent, first in a stage's rules; a chat that
// loaded the engine's copy of org.md holds them with it.
const RULES = agentRulesLabel(".claude");

function block(path: string): string {
  return `\n### ${path}\n`;
}

// The starting org.md and AI-DLC's own rules fit inline; about 7 KB of the
// organization's own rules in org.md takes a stage's rules over the inline size,
// and leaving out what the chat loaded brings them back under.
function orgRulesOverInline(proj: string): void {
  const path = memoryFile(proj, "org.md");
  const org = readFileSync(path, "utf-8");
  if (!org.includes("\n## Corrections\n")) throw new Error(`${path} has no Corrections heading`);
  const rules = Array.from({ length: 80 }, (_, i) => `- Rule ${i + 1} of the organization: every service names its on-call owner and its runbook.`);
  writeFileSync(path, org.replace("\n## Corrections\n", `\n${rules.join("\n")}\n\n## Corrections\n`));
}

function pointerOnly(delivery: { results: Printed[]; final: Printed }): boolean {
  return delivery.results.length === 1 &&
    delivery.final.kind === "run-stage" &&
    typeof delivery.final.rules_held === "string" &&
    /^sha256:[0-9a-f]{64}$/.test(delivery.final.rules_held) &&
    delivery.final.rules_held_note === POINTER_NOTE &&
    delivery.final.rules_content === undefined;
}

// A step that carries the text of exactly `paths`, inline or in parts, and
// points at the rest of its bundle; its note names the files it carries.
function sentOnly(delivery: { results: Printed[]; final: Printed }, paths: string[]): boolean {
  const carried = new Set(delivery.results.flatMap((part) => (part.rules_content ?? []).map((rule) => rule.path)));
  const note = delivery.final.rules_held_note ?? "";
  return delivery.final.kind === "run-stage" &&
    /^sha256:[0-9a-f]{64}$/.test(delivery.final.rules_held ?? "") &&
    carried.size === paths.length &&
    paths.every((path) => carried.has(path) && note.includes(path)) &&
    (delivery.final.rules_in_context?.length ?? 0) > paths.length;
}

describe("Claude Code: the memory the host loaded at the chat's last load", () => {
  test("a chat that loaded these exact files gets a pointer; an edited file goes out until the next load, the others once", async () => {
    const proj = await projectFor("claude");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    const first = await next(proj, "claude", env);
    expect(pointerOnly(first), JSON.stringify(first.final).slice(0, 400)).toBe(true);
    expect(first.final.rules_in_context?.length).toBeGreaterThan(0);
    expect(bytesBesidePersona(first)).toBeLessThan(8_000);

    editTeam(proj, "Every API change carries a contract test.");
    const edited = await next(proj, "claude", env);
    expect(sentInFull(edited)).toBe(true);
    expect(JSON.stringify(edited.results)).toContain("Every API change carries a contract test.");
    // The chat holds an older copy of that one file: its text on every step (an
    // old tool result can be cleared with no hook), and a pointer to the rest.
    for (let step = 0; step < 2; step++) {
      const after = await next(proj, "claude", env);
      expect(sentOnly(after, [TEAM]), JSON.stringify(after.final).slice(0, 400)).toBe(true);
      expect(JSON.stringify(after.results)).toContain("Every API change carries a contract test.");
      expect(after.final.rules_in_context).toEqual(expect.arrayContaining([RULES, ORG, TEAM, INCEPTION]));
      // The pointer and the text ride together only with the note that says which is which.
      expect(validateDirective(after.final).valid).toBe(true);
      expect(JSON.stringify(validateDirective({ ...after.final, rules_held_note: undefined }))).toContain("needs rules_held_note");
    }

    // A compaction reloads the files from disk: the pointer again.
    await sessionStart(proj, "claude", sid, "compact");
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
    // So does /clear, under its new chat id, after that chat's first step.
    const cleared = randomUUID();
    const clearedEnv = { AIDLC_SESSION_OVERRIDE: cleared, CLAUDE_CODE_SESSION_ID: cleared, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", cleared, "clear");
    expect(sentInFull(await next(proj, "claude", clearedEnv))).toBe(true);
    expect(pointerOnly(await next(proj, "claude", clearedEnv))).toBe(true);
  });

  test("a resume or a fork after an edit, a different chat, or no session start: the text", async () => {
    const proj = await projectFor("claude");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
    await sessionStart(proj, "claude", sid, "resume");
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);

    editTeam(proj, "Release notes name every migration.");
    await sessionStart(proj, "claude", sid, "resume");
    // This session start wrote the edit into the copy Claude had just read, so
    // the load proves nothing.
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    // The copy is current at the next resume. The chat may hold that one file in
    // two versions, so its text goes out; the others are as it loaded them.
    await sessionStart(proj, "claude", sid, "compact");
    editTeam(proj, "Release notes name every owner.");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    await sessionStart(proj, "claude", sid, "resume");
    expect(sentOnly(await next(proj, "claude", env), [TEAM])).toBe(true);

    const forked = randomUUID();
    await sessionStart(proj, "claude", forked, "fork");
    for (let step = 0; step < 2; step++) {
      expect(sentInFull(await next(proj, "claude", {
        AIDLC_SESSION_OVERRIDE: forked, CLAUDE_CODE_SESSION_ID: forked, CLAUDECODE: "1",
      }))).toBe(true);
    }

    const other = randomUUID();
    await sessionStart(proj, "claude", other, "startup");
    expect(sentInFull(await next(proj, "claude", {
      AIDLC_SESSION_OVERRIDE: other, CLAUDE_CODE_SESSION_ID: randomUUID(), CLAUDECODE: "1",
    }))).toBe(true);
    const unseen = randomUUID();
    expect(sentInFull(await next(proj, "claude", {
      AIDLC_SESSION_OVERRIDE: unseen, CLAUDE_CODE_SESSION_ID: unseen, CLAUDECODE: "1",
    }))).toBe(true);
  });

  // #1330: the first chat after setup used to get the text on every step,
  // because its session start wrote the copy the import reads after Claude had
  // read the import. config writes it first now.
  test("the first chat after config holds what it loaded: the text once, then the pointer", async () => {
    const proj = configuredProject("claude");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
  });

  // A clone's first chat: AI-DLC's root parts are committed, the copy is
  // git-ignored, so the session start writes it after Claude read the imports
  // and tells the chat only where the files are. That chat holds none of them:
  // every step carries the text.
  test("the first chat in a clone, whose session start wrote the copy: the text on every step", async () => {
    const proj = await projectFor("claude");
    rmSync(join(proj, "aidlc", ".aidlc-engine", "active-memory"), { recursive: true, force: true });
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(existsSync(join(proj, "aidlc", ".aidlc-engine", "active-memory", "team.md"))).toBe(true);
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
  });

  test("a template the first /aidlc writes is not a rule of the step: no text every step, before or after a resume", async () => {
    let kept: Record<string, string> = {};
    const proj = configuredProject("claude", (dir) => {
      kept = withoutTeamFiles(dir);
    });
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    writeBack(proj, kept);
    const first = await next(proj, "claude", env);
    expect(sentInFull(first)).toBe(true);
    expect(first.final.rules_in_context?.some((path) => /\/(team|project)\.md$/.test(path))).toBe(false);
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
    await sessionStart(proj, "claude", sid, "resume");
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
  });

  test("an edited file too large to ride beside its step comes in parts, and the step still points at the rest", async () => {
    const proj = await projectFor("claude");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    editTeam(proj, Array.from({ length: 400 }, (_, i) => `Service ${i + 1} names its on-call owner, its runbook and its dashboard.`).join("\n- "));
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    const after = await next(proj, "claude", env);
    expect(after.results.length).toBeGreaterThan(1);
    expect(after.final.rules_content).toBeUndefined();
    expect(sentOnly(after, [TEAM])).toBe(true);
    expect(JSON.stringify(after.results)).toContain("Service 400 names its on-call owner");
  });

  test("an import that does not name a rule file of the stage: the text", async () => {
    const proj = await projectFor("claude");
    editTeam(proj, "Pair on every schema change.");
    const stub = join(proj, ".claude", "rules", "aidlc.md");
    writeFileSync(stub, readFileSync(stub, "utf-8").replace(/^@.*\/memory\/team\.md\n/m, ""));
    const sid = randomUUID();
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", {
      AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1",
    }))).toBe(true);
  });

  test("a stub that imports the memory files themselves holds org.md without AI-DLC's own rules: their text on every step", async () => {
    const proj = await projectFor("claude");
    const stub = join(proj, ".claude", "rules", "aidlc.md");
    writeFileSync(stub, readFileSync(stub, "utf-8").replaceAll("aidlc/.aidlc-engine/active-memory/", "aidlc/spaces/default/memory/"));
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    expect(sentOnly(await next(proj, "claude", env), [RULES])).toBe(true);
  });

  test("an update that rewords AI-DLC's own rules mid-chat: the text until the chat next loads them, a resume included", async () => {
    const proj = await projectFor("claude");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
    editAgentRules(proj, "claude");
    const changed = await next(proj, "claude", env);
    expect(sentInFull(changed)).toBe(true);
    expect(JSON.stringify(changed.results)).toContain(REWORDED);
    expect(sentOnly(await next(proj, "claude", env), [RULES])).toBe(true);
    // A resume replays the chat as it was, the older wording in it.
    await sessionStart(proj, "claude", sid, "resume");
    expect(sentOnly(await next(proj, "claude", env), [RULES])).toBe(true);
    // A compaction loads the copy again, which now starts with the new wording.
    await sessionStart(proj, "claude", sid, "compact");
    expect(pointerOnly(await next(proj, "claude", env))).toBe(true);
  });

  test("a copy of org.md the session start could not write: its text and AI-DLC's own rules on every step", async () => {
    const proj = await projectFor("claude");
    const copyOrg = join(proj, "aidlc", ".aidlc-engine", "active-memory", "org.md");
    rmSync(copyOrg, { force: true });
    mkdirSync(copyOrg);
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    expect(sentInFull(await next(proj, "claude", env))).toBe(true);
    // Neither reached the chat: both come from that copy.
    expect(sentOnly(await next(proj, "claude", env), [RULES, ORG])).toBe(true);
  });
});

describe("Claude Code: an agent the chat starts is handed what the chat did not load", () => {
  test("an agent this chat starts is not handed again the files the chat loaded, and what it is handed fits inline", async () => {
    const proj = configuredProject("claude", orgRulesOverInline);
    const sid = randomUUID();
    await sessionStart(proj, "claude", sid, "startup");
    const context = await agentStart(proj, sid);
    expect(context).toContain("stage:requirements-analysis");
    expect(context).toContain(`${HELD_LINE}${RULES}, ${ORG}, ${INCEPTION}.`);
    expect(context).not.toContain(block(ORG));
    expect(context).not.toContain(block(INCEPTION));
    expect(context).not.toContain(READ_LEAD);
    expect(Buffer.byteLength(context, "utf-8")).toBeLessThanOrEqual(INLINE_MAX);
  });

  test("a file edited since the chat loaded it comes whole and the rest are named; after a step and a reload, none", async () => {
    const proj = configuredProject("claude", orgRulesOverInline);
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    editTeam(proj, "Every API change carries a contract test.");
    const edited = await agentStart(proj, sid);
    expect(edited).toContain(block(TEAM));
    expect(edited).toContain("Every API change carries a contract test.");
    expect(edited).toContain(`${HELD_LINE}${RULES}, ${ORG}, ${INCEPTION}.`);
    expect(edited).not.toContain(block(ORG));
    expect(edited).not.toContain(READ_LEAD);
    expect(Buffer.byteLength(edited, "utf-8")).toBeLessThanOrEqual(INLINE_MAX);

    // A step brings the engine's copy up to date, so the chat's next load holds the edit too.
    await next(proj, "claude", env);
    await sessionStart(proj, "claude", sid, "compact");
    const reloaded = await agentStart(proj, sid);
    expect(reloaded).toContain(`${HELD_LINE}${RULES}, ${ORG}, ${TEAM}, ${INCEPTION}.`);
    expect(reloaded).not.toContain(block(TEAM));
    expect(reloaded).not.toContain(READ_LEAD);
  });

  test("an edit with no step before the chat loads again: every file, and the line about a saved file", async () => {
    const proj = configuredProject("claude", orgRulesOverInline);
    const sid = randomUUID();
    await sessionStart(proj, "claude", sid, "startup");
    editTeam(proj, "Release notes name every migration.");
    // This load's own session start writes the copy the chat may already have read.
    await sessionStart(proj, "claude", sid, "compact");
    const context = await agentStart(proj, sid);
    expect(context.startsWith(READ_LEAD)).toBe(true);
    expect(context).toContain(block(ORG));
    expect(context).toContain(block(TEAM));
    expect(context).not.toContain(HELD_LINE);
  });

  test("a resume after an edit a step has copied: that file whole, the rest named", async () => {
    const proj = configuredProject("claude", orgRulesOverInline);
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    editTeam(proj, "Pair on every schema change.");
    await next(proj, "claude", env);
    await sessionStart(proj, "claude", sid, "resume");
    const context = await agentStart(proj, sid);
    expect(context).toContain(block(TEAM));
    expect(context).toContain("Pair on every schema change.");
    expect(context).toContain(`${HELD_LINE}${RULES}, ${ORG}, ${INCEPTION}.`);
    expect(context).not.toContain(READ_LEAD);
  });

  test("a team build's agent gets the lead's rules whole, and the files its chat loaded named", async () => {
    const proj = configuredProject("claude", orgRulesOverInline);
    mkdirSync(join(proj, "lead"), { recursive: true });
    writeFileSync(join(proj, "lead", "team.md"), "# Team-Level Rules\n\n## Mandated\n\n- Every endpoint has an owner named in its module header.\n");
    const state = seededStateFile(proj);
    writeFileSync(state, readFileSync(state, "utf-8").replace(/^(- \*\*Current Stage\*\*: .*)$/m, "$1\n- **Lead Project Rules**: lead/team.md"));
    const sid = randomUUID();
    await sessionStart(proj, "claude", sid, "startup");
    const context = await agentStart(proj, sid);
    expect(context).toContain(block("lead/team.md"));
    expect(context).toContain("Every endpoint has an owner named in its module header.");
    expect(context).toContain(`${HELD_LINE}${RULES}, ${ORG}, ${INCEPTION}.`);
    expect(context).not.toContain(READ_LEAD);
  });

  test("rules still over the size once the loaded files are left out: the line about a saved file first, the named files soon after", async () => {
    const proj = configuredProject("claude");
    const sid = randomUUID();
    await sessionStart(proj, "claude", sid, "startup");
    const rules = Array.from({ length: 140 }, (_, i) => `- Rule ${i + 1}: every change to module ${i + 1} names its owner and its test.`);
    appendFileSync(memoryFile(proj, "team.md"), `\n${rules.join("\n")}\n`);
    const context = await agentStart(proj, sid);
    expect(context.startsWith(READ_LEAD)).toBe(true);
    const held = context.indexOf(`${HELD_LINE}${RULES}, ${ORG}, ${INCEPTION}.`);
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThan(2000);
    expect(context).toContain(rules[rules.length - 1]);
    expect(context).not.toContain(block(ORG));
  });

  test("a fork, another chat, no chat named, or an agent that starts without the project instructions: every file", async () => {
    const proj = configuredProject("claude", orgRulesOverInline);
    const sid = randomUUID();
    await sessionStart(proj, "claude", sid, "startup");
    const forked = randomUUID();
    await sessionStart(proj, "claude", forked, "fork");
    for (const chat of [forked, randomUUID(), undefined]) {
      const context = await agentStart(proj, chat);
      expect(context.startsWith(READ_LEAD), String(chat)).toBe(true);
      expect(context, String(chat)).toContain(block(ORG));
      expect(context, String(chat)).not.toContain(HELD_LINE);
    }
    // A roster agent whose definition keeps the project instructions out of its start.
    const agentFile = join(proj, ".claude", "agents", "aidlc-product-lead-agent.md");
    writeFileSync(agentFile, readFileSync(agentFile, "utf-8").replace(/^---\n/, "---\nomitClaudeMd: true\n"));
    const bare = await agentStart(proj, sid);
    expect(bare.startsWith(READ_LEAD)).toBe(true);
    expect(bare).toContain(block(ORG));
    expect(bare).not.toContain(HELD_LINE);
  });
});

describe("Kiro CLI and opencode: the host sends the memory files with every request", () => {
  test("Kiro CLI: the pointer inside the chat, even after an edit; the text outside it or on an upgraded agent", async () => {
    const proj = await projectFor("kiro");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, KIRO_SESSION_ID: sid };
    await sessionStart(proj, "kiro", sid, "startup");
    expect(sentInFull(await next(proj, "kiro", env))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro", env))).toBe(true);
    // Kiro holds the edited file at once, but the step after a change hands the
    // text once, so the change is in front of the agent; then the pointer again.
    editTeam(proj, "Every queue has a dead-letter alarm.");
    const changed = await next(proj, "kiro", env);
    expect(sentInFull(changed)).toBe(true);
    expect(JSON.stringify(changed.results)).toContain("Every queue has a dead-letter alarm.");
    expect(pointerOnly(await next(proj, "kiro", env))).toBe(true);
    // A chat resumed after the rules changed while it was closed: the text once.
    editTeam(proj, "Every alarm names its runbook.");
    await sessionStart(proj, "kiro", sid, "startup");
    expect(sentInFull(await next(proj, "kiro", env))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro", env))).toBe(true);

    expect(sentInFull(await next(proj, "kiro", { AIDLC_SESSION_OVERRIDE: sid }))).toBe(true);

    // An agent file rewritten to the 3.0 format: what that engine loads is not proven.
    const agentPath = join(proj, ".kiro", "agents", "aidlc.json");
    const agent = JSON.parse(readFileSync(agentPath, "utf-8")) as Record<string, unknown>;
    writeFileSync(agentPath, JSON.stringify({ ...agent, hooks: [] }, null, 2));
    const upgraded = randomUUID();
    await sessionStart(proj, "kiro", upgraded, "startup");
    expect(sentInFull(await next(proj, "kiro", { AIDLC_SESSION_OVERRIDE: upgraded, KIRO_SESSION_ID: upgraded }))).toBe(true);
  });

  test("opencode: the pointer under opencode; the text outside it or without the memory instructions", async () => {
    const proj = await projectFor("opencode");
    const sid = randomUUID();
    await sessionStart(proj, "opencode", sid, "startup");
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    expect(pointerOnly(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    editTeam(proj, "Every endpoint has an owner.");
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    expect(pointerOnly(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid }))).toBe(true);

    const config = join(proj, "opencode.json");
    const parsed = JSON.parse(readFileSync(config, "utf-8")) as { instructions: string[] };
    writeFileSync(config, JSON.stringify({ ...parsed, instructions: parsed.instructions.filter((entry) => !entry.includes("/memory/")) }));
    const fresh = randomUUID();
    await sessionStart(proj, "opencode", fresh, "startup");
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: fresh, OPENCODE: "1" }))).toBe(true);
  });

  // Right after an update, opencode.json still names the copy where the
  // earlier release kept it. The engine writes that copy until the refresh
  // re-points the include and then removes it, so a chat on that include is
  // never sent a pointer to it: it gets the text.
  test("opencode: an earlier release's instructions glob gets the text, never the pointer", async () => {
    const proj = await projectFor("opencode");
    const config = join(proj, "opencode.json");
    const parsed = JSON.parse(readFileSync(config, "utf-8")) as { instructions: string[] };
    writeFileSync(config, JSON.stringify({
      ...parsed,
      instructions: parsed.instructions.map((entry) => entry.replace("aidlc/.aidlc-engine/active-memory/", ["aidlc", "active-memory/"].join("/"))),
    }));
    const sid = randomUUID();
    await sessionStart(proj, "opencode", sid, "startup");
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
  });

  test("opencode: an include of the memory files themselves holds org.md without AI-DLC's own rules: the text", async () => {
    const proj = await projectFor("opencode");
    const config = join(proj, "opencode.json");
    const parsed = JSON.parse(readFileSync(config, "utf-8")) as { instructions: string[] };
    writeFileSync(config, JSON.stringify({
      ...parsed,
      instructions: parsed.instructions.map((entry) => entry.replace("aidlc/.aidlc-engine/active-memory/", "aidlc/spaces/default/memory/")),
    }));
    const sid = randomUUID();
    await sessionStart(proj, "opencode", sid, "startup");
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    // A helper it starts reads the same include, so its start carries the rules.
    expect(await helperStartRules(proj, "opencode", sid)).toBe(true);
  });

  test("Kiro CLI: an update that rewords AI-DLC's own rules: the text once, then the pointer", async () => {
    const proj = await projectFor("kiro");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, KIRO_SESSION_ID: sid };
    await sessionStart(proj, "kiro", sid, "startup");
    expect(sentInFull(await next(proj, "kiro", env))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro", env))).toBe(true);
    editAgentRules(proj, "kiro");
    const changed = await next(proj, "kiro", env);
    expect(sentInFull(changed)).toBe(true);
    expect(JSON.stringify(changed.results)).toContain(REWORDED);
    // The step that sent the text wrote the copy again, and Kiro reads the copy
    // with every request: the pointer.
    expect(pointerOnly(await next(proj, "kiro", env))).toBe(true);
  });

  test("opencode: a helper's start gets no copy of the rules where the include loads them, the copy where it does not", async () => {
    const proj = await projectFor("opencode");
    const sid = randomUUID();
    await sessionStart(proj, "opencode", sid, "startup");
    expect(await helperStartRules(proj, "opencode", sid)).toBe(false);
    // An edit the include's copy does not hold yet: the rules go in, until a step brings that copy up to date.
    editTeam(proj, "Every endpoint has an owner.");
    expect(await helperStartRules(proj, "opencode", sid)).toBe(true);
    await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" });
    expect(await helperStartRules(proj, "opencode", sid)).toBe(false);
    // No chat named, or a chat with no session start on record.
    expect(await helperStartRules(proj, "opencode", undefined)).toBe(true);
    expect(await helperStartRules(proj, "opencode", randomUUID())).toBe(true);

    const config = join(proj, "opencode.json");
    const parsed = JSON.parse(readFileSync(config, "utf-8")) as { instructions: string[] };
    const kept = parsed.instructions.filter((entry) => !entry.includes("memory/"));
    expect(kept.length).toBeLessThan(parsed.instructions.length);
    writeFileSync(config, JSON.stringify({ ...parsed, instructions: kept }));
    const fresh = randomUUID();
    await sessionStart(proj, "opencode", fresh, "startup");
    expect(await helperStartRules(proj, "opencode", fresh)).toBe(true);
  });

  test("Kiro CLI: the stage-rules hook still proposes the copy beside its preload", async () => {
    const proj = await projectFor("kiro");
    const sid = randomUUID();
    await sessionStart(proj, "kiro", sid, "startup");
    expect(await helperStartRules(proj, "kiro", sid)).toBe(true);
  });

  // A team that keeps opencode.jsonc writes comments and trailing commas in
  // it; the include proof reads that file as jsonc, so the pointer still
  // replaces the text once the chat holds it.
  test("opencode: a commented opencode.jsonc with the memory instructions still proves the include", async () => {
    const proj = await projectFor("opencode");
    const config = join(proj, "opencode.json");
    const body = JSON.stringify(JSON.parse(readFileSync(config, "utf-8")), null, 2).slice(1, -1).trimEnd();
    rmSync(config);
    writeFileSync(join(proj, "opencode.jsonc"), `{\n  // The team keeps its config as jsonc, with a trailing comma.${body},\n}\n`);
    const sid = randomUUID();
    await sessionStart(proj, "opencode", sid, "startup");
    expect(sentInFull(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
    expect(pointerOnly(await next(proj, "opencode", { AIDLC_SESSION_OVERRIDE: sid, OPENCODE: "1" }))).toBe(true);
  });
});

describe("Codex: this thread was given the bundle and nothing since could have dropped it", () => {
  test("the text once, then the pointer; a compaction, a resume or a compacted rollout sends it again", async () => {
    const proj = await projectFor("codex");
    const sid = randomUUID();
    const rollout = { path: join(proj, "rollout.jsonl") };
    writeFileSync(rollout.path, `${JSON.stringify({ timestamp: new Date(Date.now() - 60_000).toISOString(), type: "session_meta", payload: { id: sid } })}\n`);
    const env = { AIDLC_SESSION_OVERRIDE: sid, CODEX_THREAD_ID: sid, CODEX_SESSION_ID: sid };
    await sessionStart(proj, "codex", sid, "startup", { TRANSCRIPT: rollout.path });
    const first = await next(proj, "codex", env, rollout);
    expect(sentInFull(first)).toBe(true);
    // The step opens with its line for the person, so the rollout is read for
    // the step itself, wherever its kind sits in the line.
    expect(first.final.narration).toBeDefined();
    const second = await next(proj, "codex", env, rollout);
    expect(pointerOnly(second)).toBe(true);
    expect(second.bytes).toBeLessThan(first.bytes);

    // The Stop hook's own consultation runs in a hook with no Codex variable:
    // the payload names the chat, so it answers what the agent was answered.
    const probe = { AIDLC_SESSION_OVERRIDE: sid, AIDLC_STOP_HOOK_PROBE: "1" };
    expect(pointerOnly(await next(proj, "codex", probe))).toBe(true);

    await preCompact(proj, "codex", sid);
    recordCompaction(rollout, new Date());
    // A consultation never counts as handing the text over.
    expect(sentInFull(await next(proj, "codex", probe))).toBe(true);
    expect(sentInFull(await next(proj, "codex", env, rollout))).toBe(true);
    expect(pointerOnly(await next(proj, "codex", env, rollout))).toBe(true);
    // A compaction no hook reported, seen in the thread's own rollout.
    recordCompaction(rollout, new Date(Date.now() + 1_000));
    expect(sentInFull(await next(proj, "codex", env, rollout))).toBe(true);

    await sessionStart(proj, "codex", sid, "resume", { TRANSCRIPT: rollout.path });
    expect(sentInFull(await next(proj, "codex", env, rollout))).toBe(true);
    // Another thread's command never uses this thread's record.
    expect(sentInFull(await next(proj, "codex", { AIDLC_SESSION_OVERRIDE: sid, CODEX_THREAD_ID: randomUUID() }))).toBe(true);
  });

  test("rules Codex cut short (inline or in parts) are sent again until a whole copy is in the rollout", async () => {
    for (const grown of [false, true]) {
      const proj = await projectFor("codex");
      // A grown team.md sends the rules in parts before the run-stage.
      if (grown) editTeam(proj, Array.from({ length: 40 }, (_, index) => `Team practice ${index}: ${"x".repeat(900)}`).join("\n- "));
      const sid = randomUUID();
      const rollout: Rollout = { path: join(proj, "rollout.jsonl") };
      writeFileSync(rollout.path, "");
      const env = { AIDLC_SESSION_OVERRIDE: sid, CODEX_THREAD_ID: sid, CODEX_SESSION_ID: sid };
      await sessionStart(proj, "codex", sid, "startup", { TRANSCRIPT: rollout.path });
      // The model asked for a small output budget: Codex kept each rule's ends.
      const cut = await next(proj, "codex", env, { ...rollout, cut: true });
      expect(sentInFull(cut)).toBe(true);
      const again = await next(proj, "codex", env, { ...rollout, cut: true });
      expect(sentInFull(again)).toBe(true);
      // The chat's first step also carried the conductor persona, so the rules
      // travelled in parts beside it whatever their size. From the second step
      // on, the shape is the rules' own: inline while they fit, in parts once
      // the team's memory grows.
      expect(again.results.length > 1, `parts when grown=${grown}`).toBe(grown);
      expect(sentInFull(await next(proj, "codex", env, rollout))).toBe(true);
      expect(pointerOnly(await next(proj, "codex", env, rollout))).toBe(true);
    }
  });
});

// Kiro IDE's hooks, as the host runs them: a prompt (UserPromptSubmit, which
// starts a chat that has not started) and the end of a turn (Stop).
async function kiroIdeHook(proj: string, target: string, payload: Record<string, unknown>): Promise<string> {
  return await run(
    proj,
    [process.execPath, join(proj, ".kiro", "tools", "aidlc.ts"), "engine", "adapter", "kiro-ide", target],
    {},
    JSON.stringify({ cwd: proj, ...payload }),
  );
}

function kiroIdePrompt(proj: string, sessionId: string): Promise<string> {
  return kiroIdeHook(proj, "record-human-turn", { hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "carry on" });
}

function kiroIdeStop(proj: string, sessionId: string): Promise<string> {
  return kiroIdeHook(proj, "continue-workflow", { hook_event_name: "Stop", session_id: sessionId });
}

const kiroChat = (): string => `sess_${randomUUID()}`;
// The chat runs `next` in a shell with no chat id (Kiro IDE).
const inKiroIde = (sid: string): Record<string, string> => ({ AIDLC_SESSION_OVERRIDE: sid });
const STEERING = [".kiro", "steering", "aidlc-active-memory.md"];

// A copy whose first chat ran a turn: its session start wrote the memory text
// into the steering file (that chat had captured the shipped reference form).
async function kiroIdeProject(): Promise<string> {
  const proj = copiedProject("kiro-ide");
  const first = kiroChat();
  await kiroIdePrompt(proj, first);
  expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(first)))).toBe(true);
  await kiroIdeStop(proj, first);
  return proj;
}

describe("Kiro IDE: the chat holds the steering file it captured when it started", () => {
  test("the memory text goes into the gitignored steering file; a chat that started with it gets the pointer, an edited file its text", async () => {
    const proj = await kiroIdeProject();
    const steering = readFileSync(join(proj, ...STEERING), "utf-8");
    expect(steering).toMatch(/^---\ninclusion: always\n---\n/);
    expect(steering).toContain('<memory-file path="aidlc/spaces/default/memory/org.md">');
    // AI-DLC's own rules in a block of their own, then org.md without the copy of them it carries.
    expect(steering).toContain(`<memory-file path="${agentRulesLabel(".kiro")}">\n${agentRulesText()}</memory-file>`);
    expect(steering).toContain(readFileSync(memoryFile(proj, "org.md"), "utf-8").replace(carriedAgentRulesText(), ""));
    // Its first line says where the blocks come from and which files are the person's to edit.
    expect(steering).toContain(
      "<!-- AI-DLC writes this file for every chat: first the rules for every agent that come with AI-DLC (from its " +
        "stage protocol), then your files in aidlc/spaces/default/memory/. Edit those files for your own rules; this file is replaced. -->",
    );
    expect(readFileSync(join(REPO_ROOT, "dist", "kiro-ide", ".gitignore"), "utf-8"))
      .toContain("\n.kiro/steering/aidlc-active-memory.md\n");

    const sid = kiroChat();
    await kiroIdePrompt(proj, sid);
    // The chat's first step hands it the text once (live, an agent in a new
    // chat once ignored a team rule its steering held on a pointer step).
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    const held = await next(proj, "kiro-ide", inKiroIde(sid));
    expect(pointerOnly(held), JSON.stringify(held.final).slice(0, 400)).toBe(true);
    expect(bytesBesidePersona(held)).toBeLessThan(8_000);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);

    // The chat keeps the copy it started with: after an edit, that file's text every step.
    editTeam(proj, "Every queue has a dead-letter alarm.");
    const edited = await next(proj, "kiro-ide", inKiroIde(sid));
    expect(sentInFull(edited)).toBe(true);
    expect(JSON.stringify(edited.results)).toContain("Every queue has a dead-letter alarm.");
    const after = await next(proj, "kiro-ide", inKiroIde(sid));
    expect(sentOnly(after, [TEAM]), JSON.stringify(after.final).slice(0, 400)).toBe(true);
    expect(JSON.stringify(after.results)).toContain("Every queue has a dead-letter alarm.");
    await kiroIdeStop(proj, sid);

    // That step wrote the new text into the file, so a chat that starts now holds it.
    expect(readFileSync(join(proj, ...STEERING), "utf-8")).toContain("Every queue has a dead-letter alarm.");
    const later = kiroChat();
    await kiroIdePrompt(proj, later);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(later)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(later)))).toBe(true);
    await kiroIdeStop(proj, later);

    // Going back to the older chat starts nothing new for it: still that file's text.
    await kiroIdePrompt(proj, sid);
    expect(sentOnly(await next(proj, "kiro-ide", inKiroIde(sid)), [TEAM])).toBe(true);
  });

  // A second run reported on #2167 piped most steps through a filter that
  // dropped rules_content; the engine records a delivery as it prints the step,
  // so the pipe outside it left every later step a pointer. The guard card
  // notes the shell call it lets through, and the next card forgets what this
  // chat's last step named when that call piped or captured a step away.
  test("a step the agent piped or captured away does not count: the next step carries the text again", async () => {
    const proj = await kiroIdeProject();
    const sid = kiroChat();
    await kiroIdePrompt(proj, sid);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    const record = join(proj, "aidlc", ".aidlc-engine", "sessions", `${sid}.rules-delivered.json`);
    const card = (tool: string, command: string) =>
      kiroIdeHook(proj, "guard-tool-call", {
        hook_event_name: "PreToolUse",
        session_id: sid,
        tool_name: tool,
        tool_input: { command, cwd: proj },
      });
    const piped = [
      ["execute_bash", "aidlc engine orchestrate next 2>&1 | python3 -c \"import sys,json; d=json.load(sys.stdin); " +
        "print(json.dumps({k:v for k,v in d.items() if k not in ('steering','rules_in_context','rules_content')}))\""],
      ["execute_bash", "out=$(aidlc engine orchestrate next 2>&1); echo \"$out\" | head -50"],
      ["execute_pwsh", "$x = aidlc engine orchestrate next | ConvertFrom-Json"],
    ];
    for (const [tool, command] of piped) {
      // The card lets the call through; the engine runs the step with the pipe outside it.
      await card(tool, command);
      expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid))), command).toBe(true);
      // The agent's next call is the next card: the piped step is forgotten.
      await card(tool, "aidlc engine orchestrate next");
      expect((JSON.parse(readFileSync(record, "utf-8")) as { last: string }).last, command).toBe("");
      expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(sid))), command).toBe(true);
      expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid))), command).toBe(true);
    }
    await card("execute_bash", "aidlc engine orchestrate next");
    await card("execute_bash", "aidlc engine orchestrate next 2>&1");
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    await kiroIdeStop(proj, sid);
  });

  test("two chats at once: a file's text unless every chat with an open turn holds it as it is now", async () => {
    const proj = await kiroIdeProject();
    const a = kiroChat();
    await kiroIdePrompt(proj, a);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(a)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(a)))).toBe(true);
    // B starts while A's turn runs: both hold the same file, so either is fine.
    const b = kiroChat();
    await kiroIdePrompt(proj, b);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(b)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(b)))).toBe(true);

    // The memory changes and C starts with the new text while A, holding the
    // old one, still has its turn open: a command placed in C may be A's.
    editTeam(proj, "Every alarm names its runbook.");
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(b)))).toBe(true);
    await kiroIdeStop(proj, b);
    const c = kiroChat();
    await kiroIdePrompt(proj, c);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(c)))).toBe(true);
    expect(sentOnly(await next(proj, "kiro-ide", inKiroIde(c)), [TEAM])).toBe(true);
    // A's turn ends: C alone runs, and C holds the file.
    await kiroIdeStop(proj, a);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(c)))).toBe(true);
    await kiroIdeStop(proj, c);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(c)))).toBe(true);
  });

  test("Kiro CLI v3 on the same files: the chat its shell names", async () => {
    const proj = await kiroIdeProject();
    const sid = kiroChat();
    await kiroIdePrompt(proj, sid);
    expect(sentInFull(await next(proj, "kiro-ide", { ...inKiroIde(sid), KIRO_SESSION_ID: sid }))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", { ...inKiroIde(sid), KIRO_SESSION_ID: sid }))).toBe(true);
    expect(sentInFull(await next(proj, "kiro-ide", { ...inKiroIde(sid), KIRO_SESSION_ID: kiroChat() }))).toBe(true);
  });

  // #1330: the first chat after setup got the text on every step.
  test("the first chat after config holds its steering file: the text once, then the pointer", async () => {
    const proj = configuredProject("kiro-ide");
    const sid = kiroChat();
    await kiroIdePrompt(proj, sid);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    await kiroIdeStop(proj, sid);
  });

  // The engine's memory copy is for the other tools' includes; nothing on the
  // Kiro IDE tree reads it, so writing it at a chat's start changes nothing
  // that chat holds.
  test("a memory copy written at a chat's start is not a reload of its steering file", async () => {
    const proj = await kiroIdeProject();
    rmSync(join(proj, "aidlc", ".aidlc-engine", "active-memory", "org.md"));
    const sid = kiroChat();
    await kiroIdePrompt(proj, sid);
    expect(existsSync(join(proj, "aidlc", ".aidlc-engine", "active-memory", "org.md"))).toBe(true);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    await kiroIdeStop(proj, sid);
  });

  test("a template the first /aidlc writes is not a rule of the step: no text every step", async () => {
    let kept: Record<string, string> = {};
    const proj = configuredProject("kiro-ide", (dir) => {
      kept = withoutTeamFiles(dir);
    });
    const sid = kiroChat();
    await kiroIdePrompt(proj, sid);
    writeBack(proj, kept);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(sid)))).toBe(true);
    await kiroIdeStop(proj, sid);
  });

  test("a fresh clone without the file, or a memory too large to put in every chat: the text", async () => {
    const proj = await kiroIdeProject();
    // The file is gitignored, so a fresh clone has none: its first chat captured nothing.
    rmSync(join(proj, ...STEERING));
    const clone = kiroChat();
    await kiroIdePrompt(proj, clone);
    expect(existsSync(join(proj, ...STEERING))).toBe(true);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(clone)))).toBe(true);
    await kiroIdeStop(proj, clone);
    const second = kiroChat();
    await kiroIdePrompt(proj, second);
    expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(second)))).toBe(true);
    expect(pointerOnly(await next(proj, "kiro-ide", inKiroIde(second)))).toBe(true);
    await kiroIdeStop(proj, second);

    editTeam(proj, Array.from({ length: 80 }, (_, index) => `Team practice ${index}: ${"x".repeat(900)}`).join("\n- "));
    for (const big of [kiroChat(), kiroChat()]) {
      await kiroIdePrompt(proj, big);
      expect(readFileSync(join(proj, ...STEERING), "utf-8")).toContain("#[[file:aidlc/spaces/default/memory/team.md]]");
      expect(sentInFull(await next(proj, "kiro-ide", inKiroIde(big)))).toBe(true);
      await kiroIdeStop(proj, big);
    }
  });

  test("a repo that still tracks the steering file is asked once whether to stop tracking it", async () => {
    // An earlier release shipped the file, and the team committed it.
    const proj = copiedProject("kiro-ide");
    const git = (...args: string[]) => spawnSync("git", args, { cwd: proj, encoding: "utf-8" });
    expect(git("init", "-q").status).toBe(0);
    expect(git("add", "--", ".kiro/steering/aidlc-active-memory.md").status).toBe(0);
    const asked = await kiroIdePrompt(proj, kiroChat());
    expect(asked).toContain("Your repo tracks .kiro/steering/aidlc-active-memory.md, which AI-DLC now rebuilds for each chat.");
    expect(asked).toContain("Do you want me to stop tracking it? Your memory files stay as they are.");
    expect(asked).toContain("git rm --cached -- .kiro/steering/aidlc-active-memory.md");
    expect(await kiroIdePrompt(proj, kiroChat())).not.toContain("Your repo tracks");
  });

  test("config writes the project's memory text into the file and refreshes over the engine's copy", () => {
    const release = join(REPO_ROOT, "dist-release", "kiro-ide");
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "aidlc-t-rules-kiro-ide-"));
    projects.push(dir);
    mkdirSync(join(dir, ".git"));
    const machine = mkdtempSync(join(realpathSync(tmpdir()), "aidlc-t-rules-machine-"));
    projects.push(machine);
    const config = () => spawnSync(process.execPath, [
      join(REPO_ROOT, "core", "tools", "aidlc-init.ts"),
      "config", "--project-dir", dir, "--from", release, "--harness", "kiro", "--mcp", "none", "--yes",
    ], {
      cwd: dir,
      encoding: "utf-8",
      env: { ...childEnv({}), AIDLC_INSTALL_ROOT: join(machine, "share", "aidlc"), AIDLC_BIN_DIR: join(machine, "bin") },
    });
    const first = config();
    expect(first.status, `${first.stdout}${first.stderr}`).toBe(0);
    const steering = join(dir, ...STEERING);
    expect(readFileSync(steering, "utf-8")).toContain('<memory-file path="aidlc/spaces/default/memory/team.md">');
    // The engine writes the file again after an edit; the next refresh neither
    // refuses it as a local change nor puts the reference form back.
    editTeam(dir, "Every schema change has a migration test.");
    writeFileSync(steering, `${readFileSync(steering, "utf-8")}\n`);
    const refreshed = config();
    expect(refreshed.status, `${refreshed.stdout}${refreshed.stderr}`).toBe(0);
    expect(readFileSync(steering, "utf-8")).toContain("Every schema change has a migration test.");
    const manifest = JSON.parse(readFileSync(join(dir, ".kiro", "tools", "data", "aidlc-manifest.json"), "utf-8")) as {
      files?: Record<string, string>;
    };
    expect(Object.keys(manifest.files ?? {})).not.toContain(".kiro/steering/aidlc-active-memory.md");
  });
});

describe("tools with no proven copy keep sending the text", () => {
  for (const harness of ["cursor", "copilot"]) {
    test(harness, async () => {
      const proj = await projectFor(harness);
      const sid = randomUUID();
      const env = {
        AIDLC_SESSION_OVERRIDE: sid, KIRO_SESSION_ID: sid, OPENCODE: "1", CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1",
      };
      await sessionStart(proj, harness, sid, "startup");
      expect(sentInFull(await next(proj, harness, env))).toBe(true);
      expect(sentInFull(await next(proj, harness, env))).toBe(true);
    });
  }
});

// The conductor persona (aidlc-common/conductor.md, 10.6 KB: how every agent
// writes files and runs AI-DLC's commands, the diary rules, the voice rules)
// used to ride the FIRST run-stage of the WORKFLOW only, so a person who
// carried on in a new chat, or whose chat compacted, had an agent working
// without it for the rest of the run. It now rides the first run-stage each
// CHAT sees, on the hosts whose commands name their chat; Copilot and Cursor
// keep one delivery per workflow, because there the persona travels on its own
// part and every extra delivery is one more tool call the person sees.
function personaSent(delivery: { results: Printed[] }): boolean {
  return delivery.results.some((directive) =>
    typeof directive.conductor_persona === "string" && directive.conductor_persona.length > 0
  );
}

function editPersona(proj: string, harness: string, line: string): void {
  const path = join(proj, HARNESS_DIR[harness], "aidlc-common", "conductor.md");
  appendFileSync(path, `\n${line}\n`);
}

describe("the conductor persona reaches every chat that works on the workflow", () => {
  test("Claude Code: the chat's first step carries it, the next does not, a compaction brings it back", async () => {
    const proj = await projectFor("claude");
    const sid = randomUUID();
    const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", sid, "startup");
    // Mid-workflow (the fixture has finished stages behind it).
    expect(personaSent(await next(proj, "claude", env))).toBe(true);
    expect(personaSent(await next(proj, "claude", env))).toBe(false);

    // The compacted chat no longer holds it.
    await preCompact(proj, "claude", sid);
    await sessionStart(proj, "claude", sid, "compact");
    expect(personaSent(await next(proj, "claude", env))).toBe(true);
    expect(personaSent(await next(proj, "claude", env))).toBe(false);

    const second = randomUUID();
    const secondEnv = { AIDLC_SESSION_OVERRIDE: second, CLAUDE_CODE_SESSION_ID: second, CLAUDECODE: "1" };
    await sessionStart(proj, "claude", second, "startup");
    expect(personaSent(await next(proj, "claude", secondEnv))).toBe(true);
    expect(personaSent(await next(proj, "claude", secondEnv))).toBe(false);

    // A project whose session records were never written (hooks off for a
    // launch, a fresh clone): the record is created, so the persona is handed
    // over once and not on every step.
    rmSync(join(proj, "aidlc", ".aidlc-engine", "sessions"), { recursive: true, force: true });
    expect(personaSent(await next(proj, "claude", env))).toBe(true);
    expect(personaSent(await next(proj, "claude", env))).toBe(false);

    editPersona(proj, "claude", "- Say the step, never the machinery.");
    const updated = await next(proj, "claude", env);
    expect(personaSent(updated)).toBe(true);
    expect(JSON.stringify(updated.results)).toContain("Say the step, never the machinery.");
    expect(personaSent(await next(proj, "claude", env))).toBe(false);
  });

  test("Kiro CLI and Codex: the same, under their own chat ids", async () => {
    for (const harness of ["kiro", "codex"]) {
      const proj = await projectFor(harness);
      const sid = harness === "kiro" ? `sess_${randomUUID()}` : randomUUID();
      const env: Record<string, string> = harness === "kiro"
        ? { AIDLC_SESSION_OVERRIDE: sid, KIRO_SESSION_ID: sid }
        : { AIDLC_SESSION_OVERRIDE: sid, CODEX_THREAD_ID: sid };
      await sessionStart(proj, harness, sid, "startup");
      expect(personaSent(await next(proj, harness, env)), harness).toBe(true);
      expect(personaSent(await next(proj, harness, env)), harness).toBe(false);
    }
  });

  test("Copilot and Cursor keep one delivery per workflow (no chat signal in the command)", async () => {
    for (const harness of ["copilot", "cursor"]) {
      const proj = await projectFor(harness);
      const sid = randomUUID();
      const env = { AIDLC_SESSION_OVERRIDE: sid, CLAUDE_CODE_SESSION_ID: sid, CLAUDECODE: "1" };
      await sessionStart(proj, harness, sid, "startup");
      // Mid-workflow and no proven chat: unchanged, so nothing new arrives.
      expect(personaSent(await next(proj, harness, env)), harness).toBe(false);
      expect(personaSent(await next(proj, harness, env)), harness).toBe(false);
    }
  });
});
