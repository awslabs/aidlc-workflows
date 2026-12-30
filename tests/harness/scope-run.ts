// scope-run.ts - drive a shipped scope from the first request to done with no
// model, and check what its scope file promises.
//
// Three parts, kept apart so the person is never played by the agent part:
//   - ScopeHost spawns the real CLI the way the Claude skill does
//     (`bun .claude/tools/aidlc.ts engine ...`, run from the project) and fires
//     the real hooks Claude Code would fire for the agent's tool calls, with
//     the production guard profile, so the engine itself refuses a decision
//     no person turn backs.
//   - AgentStandIn loops on `next` and does what the stage protocol asks of
//     the agent: it writes small artifacts, runs the commands the directive
//     names exactly as given, and at every question or gate ends its turn.
//   - PersonScript is the only part that answers. It types the person's words
//     through the human-turn hook and notes each turn in the PersonTurnLedger.
//
// Expectations come from the source: the scope file's frontmatter and the
// stage files' `scopes:` lists, read here with a small parser of their own, so
// an engine misread shows up as a difference.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AuditShardEvent } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { PREVIEW_POLICY_TAG } from "../../dist/claude/.claude/tools/aidlc-artifact-resolution.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { cleanupTestProject, proposalFollowUp, REPO_ROOT, setupIntegrationProject } from "./fixtures.ts";
import { COPY_LAUNCH_CONFIG } from "./copy-launch.ts";
import { PersonTurnLedger } from "./person-turns.ts";
import { lookedAgain, looksAgainIn, type Taken } from "./look-again.ts";
import { testGuardEnvironment } from "./runner-profile.ts";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "./test-budget.ts";
import kiroManifest from "../../harness/kiro/manifest.ts";
import { LAUNCHER_ENV, LAUNCHER_PATH } from "../../core/tools/aidlc-launcher-voucher.ts";

const KIRO_HOOK_SUFFIX = kiroManifest.hookCommandSuffix ?? "";

export type Directive = Record<string, unknown> & { kind?: string };

type AuditReader = Pick<
  typeof import("../../dist/claude/.claude/tools/aidlc-lib.ts"),
  "auditBlockField" | "readAuditShardEvents" | "classifyRuntimeCompileCommand" | "findStageBySlug" | "summaryConfirmationOwed"
  | "personsWordsText"
>;
let reader: AuditReader | undefined;
function lib(): AuditReader {
  reader ??= require("../../dist/claude/.claude/tools/aidlc-lib.ts") as AuditReader;
  return reader;
}
export const field = (block: string, name: string): string | null => lib().auditBlockField(block, name);

type MessageStore = Pick<typeof import("../../dist/claude/.claude/tools/aidlc-message-store.ts"), "listMessages">;
let store: MessageStore | undefined;
function messageStore(): MessageStore {
  store ??= require("../../dist/claude/.claude/tools/aidlc-message-store.ts") as MessageStore;
  return store;
}

// ---------------------------------------------------------------------------
// Expectations, read from the source
// ---------------------------------------------------------------------------

const SCOPES_DIR = join(REPO_ROOT, "core", "scopes");
const STAGES_DIR = join(REPO_ROOT, "core", "aidlc-common", "stages");
const STAGE_GRAPH = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "data", "stage-graph.json");

function frontmatter(path: string): string[] {
  const lines = readFileSync(path, "utf-8").split(/\r?\n/);
  if (lines[0] !== "---") return [];
  const end = lines.indexOf("---", 1);
  return end < 0 ? [] : lines.slice(1, end);
}

/** The shipped scope names, from `core/scopes/aidlc-<name>.md`. */
export function shippedScopes(): string[] {
  return readdirSync(SCOPES_DIR)
    .filter((f) => /^aidlc-.+\.md$/.test(f))
    .map((f) => f.replace(/^aidlc-/, "").replace(/\.md$/, ""))
    .sort();
}

export interface DeclaredScope {
  name: string;
  depth: string;
  testStrategy: string;
  skeleton: boolean;
  existingCode: boolean;
  reviewCap: string;
  guardPolicy: string;
  sensors: boolean;
  learnings: boolean;
  summaryConfirmation: boolean;
  planApproval: boolean;
  collaborators: boolean;
}

/** What the scope file declares. Absent switches take the documented defaults. */
export function declaredScope(scope: string, file = join(SCOPES_DIR, `aidlc-${scope}.md`)): DeclaredScope {
  const values = new Map<string, string>();
  for (const line of frontmatter(file)) {
    const m = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (m) values.set(m[1], m[2].replace(/^"|"$/g, "").trim());
  }
  const on = (key: string, fallback: boolean) =>
    values.has(key) ? ["on", "true"].includes(values.get(key) ?? "") : fallback;
  const depth = values.get("depth") ?? "Standard";
  return {
    name: scope,
    depth,
    testStrategy: values.get("testStrategy") ?? depth,
    skeleton: on("skeleton", false),
    existingCode: on("existing_code", false),
    reviewCap: values.get("review_cap") ?? "adversarial",
    guardPolicy: values.get("guard_policy") ?? "strict",
    sensors: on("sensors", true),
    learnings: on("learnings", true),
    summaryConfirmation: on("summary_confirmation", true),
    planApproval: on("plan_approval", true),
    collaborators: on("collaborators", true),
  };
}

export interface SourceStage {
  slug: string;
  phase: string;
  scopes: string[];
  summaryConfirmation: boolean;
  forEachUnit: boolean;
  reviewer: string | null;
}

/** Every stage file's frontmatter, in stage-graph order. */
export function sourceStages(): SourceStage[] {
  const order = (JSON.parse(readFileSync(STAGE_GRAPH, "utf-8")) as { slug: string }[]).map((s) => s.slug);
  const stages: SourceStage[] = [];
  for (const phase of readdirSync(STAGES_DIR)) {
    for (const file of readdirSync(join(STAGES_DIR, phase))) {
      if (!file.endsWith(".md")) continue;
      const lines = frontmatter(join(STAGES_DIR, phase, file));
      const scalar = (key: string) => {
        const line = lines.find((l) => l.startsWith(`${key}:`));
        return line === undefined ? null : line.slice(key.length + 1).trim();
      };
      const scopes: string[] = [];
      const at = lines.findIndex((l) => l === "scopes:");
      if (at >= 0) {
        for (const l of lines.slice(at + 1)) {
          const m = /^\s+-\s+(\S+)/.exec(l);
          if (!m) break;
          scopes.push(m[1]);
        }
      }
      stages.push({
        slug: scalar("slug") ?? file.replace(/\.md$/, ""),
        phase: scalar("phase") ?? phase,
        scopes,
        summaryConfirmation: scalar("summary_confirmation") === "required",
        forEachUnit: scalar("for_each") === "unit-of-work",
        reviewer: scalar("reviewer"),
      });
    }
  }
  return stages.sort((a, b) => order.indexOf(a.slug) - order.indexOf(b.slug));
}

/**
 * The stages a scope runs, in order: a stage runs when its `scopes:` list names
 * the scope, and the initialization stages always run. On a project with no code
 * the engine marks reverse-engineering skipped.
 */
export function expectedStages(scope: string, projectHasCode: boolean): string[] {
  return sourceStages()
    .filter((s) => s.phase === "initialization" || s.scopes.includes(scope))
    .filter((s) => projectHasCode || s.slug !== "reverse-engineering")
    .map((s) => s.slug);
}

// ---------------------------------------------------------------------------
// Host: the real CLI and the real hooks
// ---------------------------------------------------------------------------

export interface CallRecord {
  what: string;
  ms: number;
  status: number;
}

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** Split a command line the engine printed into its words (double and single quotes). */
export function commandWords(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < line.length && ['"', "\\", "$", "`"].includes(line[i + 1])) word += line[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += c;
      started = true;
    }
  }
  if (quote) throw new Error(`unclosed quote in command: ${line}`);
  if (started) words.push(word);
  return words;
}

// The budget for one engine command or hook the host runs. Most take about a
// second, but a `next` that settles several per-Unit stage approvals at once
// starts about 1,400 git and bun processes: 25 s on a Linux box, and more than
// 300 s on a macOS runner running 8 scope-run files at once (Release run
// 37736592127), which the old per-command cap read as a hang.
const SCOPE_RUN_COMMAND_TIMEOUT_MS = 3 * NATIVE_STARTUP_TIMEOUT_MS;

export class ScopeHost {
  readonly calls: CallRecord[] = [];
  readonly trace: string[] = [];
  readonly env: NodeJS.ProcessEnv;
  session = "scope-run-session-1";
  /** The tree's own folder: the agent's commands are `bun <dir>/tools/...`. */
  readonly dir: string = ".claude";
  /** The orchestrator skill the agent follows, in the project. */
  readonly skill: string = ".claude/skills/aidlc/SKILL.md";
  /** A question is a picker whose answer comes back in the same turn; otherwise the person types the reply. */
  readonly picker: boolean = true;
  /** The stand-in deletes a per-Unit reviewer's dispatch record after the review; the protocol leaves that to the engine. */
  readonly removesDispatch: boolean = true;
  /**
   * The person's installed `aidlc` command, as the argv that runs it, where a
   * release set the project up: the engine then names its commands
   * `aidlc ...` and the wiring runs `aidlc engine hook ...`. Null for a tree
   * copied from this repository, whose commands are `bun <dir>/tools/...`.
   */
  launcher: readonly string[] | null = null;

  /**
   * `base` is the environment the person's machine gives the tool; this process's by default. The tool's own profile
   * clears AIDLC_UNATTENDED; an unattended driver (`unattended`) sets it on the tool it starts, so every process the
   * tool starts has it, a plugin started with the tool included.
   */
  constructor(readonly proj: string, base: NodeJS.ProcessEnv = process.env, opts: { unattended?: boolean } = {}) {
    const env = testGuardEnvironment({ ...base, CLAUDE_PROJECT_DIR: proj }, "production");
    delete env.AWS_AIDLC_DEFAULT_SCOPE;
    delete env.AIDLC_UNATTENDED;
    if (opts.unattended === true) env.AIDLC_UNATTENDED = "1";
    env.GIT_AUTHOR_NAME = "Scope Run";
    env.GIT_AUTHOR_EMAIL = "scope-run@example.invalid";
    env.GIT_COMMITTER_NAME = "Scope Run";
    env.GIT_COMMITTER_EMAIL = "scope-run@example.invalid";
    this.env = env;
  }

  protected spawn(what: string, argv: string[], stdin?: string, env: NodeJS.ProcessEnv = this.env): RunResult {
    const started = Date.now();
    const res = spawnSync(argv[0], argv.slice(1), {
      cwd: this.proj,
      env,
      encoding: "utf-8",
      input: stdin ?? "",
      timeout: remainingOperationTimeoutMs(SCOPE_RUN_COMMAND_TIMEOUT_MS, { phase: "scope run" }),
    });
    const result = { status: res.status ?? -1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    this.calls.push({ what, ms: Date.now() - started, status: result.status });
    this.trace.push(`$ ${what}\n  -> ${result.status} ${clip(result.stdout)}${result.stderr ? ` | err: ${clip(result.stderr)}` : ""}`);
    return result;
  }

  /** Refusals by the one PreToolUse guard the host fires (see preTool). */
  readonly refusals: string[] = [];
  /**
   * Fire the guard before every Bash and Write, and let its refusal block the
   * call, as Claude Code does. Off for the scope runs, which fire it only where
   * a refusal would stop the person; on where a case is about what the guard
   * holds while a plan waits.
   */
  fullHost = false;

  /**
   * The PreToolUse guard the host fires before Bash, Write and Task calls. Of
   * the five Claude Code runs there, only the plan-approval guard is fired: its
   * heartbeat is what tells the engine the host runs hooks, and a refusal of a
   * command the engine directed is a finding. The others guard reads and
   * direct state edits the stand-in never makes, and have their own owners.
   */
  protected preTool(tool: string, input: Record<string, unknown>): void {
    const res = this.hook("plan-approval-guard", { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input });
    if (res.status !== 2) return;
    this.refusals.push(`${tool} ${clip(JSON.stringify(input), 200)}: ${clip(res.stderr, 600)}`);
    if (this.fullHost) throw new ScopeRunRefused(`the guard refused ${tool} ${clip(JSON.stringify(input), 200)}`, res.stderr);
  }

  /** The argv for an AI-DLC command line, as the agent's shell or the tool's hook runner would run it. */
  argv(line: string): string[] {
    // A Kiro CLI hook line ends with its row's exit shape, which hands back the
    // command's own status in the shell Kiro starts it in: running the command is the same.
    const command = KIRO_HOOK_SUFFIX !== "" && line.trimEnd().endsWith(KIRO_HOOK_SUFFIX)
      ? line.trimEnd().slice(0, -KIRO_HOOK_SUFFIX.length)
      : line;
    const [first, ...rest] = commandWords(command);
    if (first === "bun" && this.launcher === null) return [process.execPath, ...rest];
    if (first === "aidlc" && this.launcher !== null) return [...this.launcher, ...rest];
    // Copilot CLI's line for AI-DLC's own launcher runs the engine under the
    // launcher's name, as the shipped file does (t-copilot-engine-launcher.test.ts).
    if (first === LAUNCHER_PATH && process.platform !== "win32") {
      return ["/usr/bin/env", `${LAUNCHER_ENV}=${first}`, ...(this.launcher ?? [process.execPath, `${this.dir}/tools/aidlc.ts`]), "engine", ...rest];
    }
    throw new Error(`the stand-in runs only ${this.launcher === null ? "bun" : "aidlc"} commands, got: ${line}`);
  }

  /** Run a command line as the agent's Bash tool would, with the host's Bash hooks. */
  bash(line: string): RunResult {
    const argv = this.argv(line);
    // The guard is fired on the engine's loop commands, where a refusal would
    // stop the person's run; logging and read-only helpers skip it.
    if (this.fullHost || /\borchestrate(?:\.ts)? (?:next|continue|report)\b|\borchestrate-?\.?ts continue\b|aidlc-orchestrate\.ts /.test(line)) {
      this.preTool("Bash", { command: line });
    }
    const res = this.spawn(line, argv);
    // The Bash PostToolUse hook acts only on transition commands, on work being
    // created (it joins the session to it) and on an engine error it relays;
    // for anything else it exits at once, so the host's call is skipped.
    const acts = lib().classifyRuntimeCompileCommand(line) === "fire" ||
      /\bintent create\b/.test(line) || /"kind"\s*:\s*"error"/.test(res.stdout);
    if (acts) this.hook("rebuild-stage-graph", {
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: line },
      tool_response: { stdout: res.stdout, stderr: res.stderr },
    });
    return res;
  }

  /** Delete a file as the agent's Bash `rm` would, with the guard before it. */
  remove(rel: string): void {
    const abs = join(this.proj, rel);
    if (this.fullHost) this.preTool("Bash", { command: `rm ${shellQuote(abs)}` });
    rmSync(abs, { force: true });
  }

  /**
   * The words a tree's command starts with before its script: `bun` with the
   * copy launch's two options when the tree holds its config file, as the
   * tree prints its commands.
   */
  bunWords(): string[] {
    return existsSync(join(this.proj, this.dir, "tools", COPY_LAUNCH_CONFIG))
      ? ["bun", `--config=${this.dir}/tools/${COPY_LAUNCH_CONFIG}`, "--no-env-file"]
      : ["bun"];
  }

  /** `bun <dir>/tools/aidlc.ts engine <args>`, the skill's dispatcher form, or `aidlc engine <args>` on an installed project. */
  engine(...args: string[]): RunResult {
    const head = this.launcher === null ? [...this.bunWords(), `${this.dir}/tools/aidlc.ts`] : ["aidlc"];
    return this.bash([...head, "engine", ...args].map(shellQuote).join(" "));
  }

  /** Write a file as the agent's Write tool would, then the host's Write hook. */
  write(rel: string, content: string): void {
    const abs = join(this.proj, rel);
    // Record files are the agent's own stage output; the guard watches code.
    if (this.fullHost || !RECORD_PREFIX.test(rel)) this.preTool("Write", { file_path: abs, content });
    mkdirSync(dirname(abs), { recursive: true });
    const existed = existsSync(abs);
    writeFileSync(abs, content);
    this.hook("write-audit-log", {
      hook_event_name: "PostToolUse",
      tool_name: "Write",
      tool_input: { file_path: abs, content },
      tool_response: { type: existed ? "update" : "create", filePath: abs },
    });
  }

  hook(name: string, payload: Record<string, unknown>): RunResult {
    return this.spawn(
      `hook ${name}`,
      [...(this.launcher ?? [process.execPath, join(this.proj, ".claude", "tools", "aidlc.ts")]), "engine", "hook", name],
      JSON.stringify({ session_id: this.session, cwd: this.proj, ...payload }),
    );
  }

  private sessions = new Set<string>();

  sessionStart(source: "startup" | "resume"): void {
    this.sessions.add(this.session);
    this.startChat(source);
  }

  /** The host's own hooks for a chat that starts. */
  protected startChat(source: "startup" | "resume"): void {
    this.hook("session-start", { hook_event_name: "SessionStart", source });
  }

  /** The id the host gives its nth chat. */
  protected sessionName(n: number): string {
    return `scope-run-session-${n}`;
  }

  /** A new chat: a fresh session id, started the way Claude Code starts one. */
  newSession(): void {
    this.session = this.sessionName(this.sessions.size + 1);
    this.sessionStart("startup");
  }

  /**
   * The person's typed line, through the host's human-turn hook. Returns what
   * the host's hooks told the agent for that turn when it shapes the agent's
   * next step (a step the hook already ran, the exact first call); this host's
   * words are left to the skill.
   */
  typed(words: string): string {
    this.hook("record-human-turn", { hook_event_name: "UserPromptSubmit", prompt: words });
    return "";
  }

  /** The person's pick in an AskUserQuestion picker, through the host's human-turn hook. */
  picked(question: string, options: string[], label: string): void {
    const questions = [{
      question,
      header: "Choice",
      multiSelect: false,
      options: options.map((o) => ({ label: o, description: o })),
    }];
    this.hook("record-human-turn", {
      hook_event_name: "PostToolUse",
      tool_name: "AskUserQuestion",
      tool_input: { questions },
      tool_response: { questions, answers: { [question]: label } },
    });
  }

  sessionStartIfNew(): void {
    if (!this.sessions.has(this.session)) this.sessionStart("startup");
  }

  /** The agent ends its turn. The Stop hook must let it end when a person is asked. */
  stop(): { blocked: boolean; reason: string } {
    return stopVerdict(this.hook("continue-workflow", { hook_event_name: "Stop", stop_hook_active: false }).stdout);
  }

  /** The agent dispatches a subagent with the Task tool: the host's Task hooks. */
  task(agent: string, prompt: string, work: () => void): void {
    const asked = { subagent_type: agent, description: "stage work", prompt };
    // As Claude Code does: exit 2 keeps the Task from starting, and an
    // updatedInput is what the subagent gets.
    const delivered = this.hook("deliver-stage-rules", { hook_event_name: "PreToolUse", tool_name: "Task", tool_input: asked });
    if (delivered.status === 2) {
      throw new ScopeRunStuck(`the Task hook kept ${agent} from starting: ${clip(delivered.stderr || delivered.stdout, 800)}`);
    }
    const updated = (parseJson(delivered.stdout)?.hookSpecificOutput as { updatedInput?: unknown } | undefined)?.updatedInput;
    const input = updated && typeof updated === "object" ? { ...asked, ...(updated as Record<string, unknown>) } : asked;
    this.preTool("Task", input);
    work();
    this.hook("log-subagent", { hook_event_name: "SubagentStop", agent_type: agent, stop_hook_active: false });
    this.hook("deliver-stage-rules", {
      hook_event_name: "PostToolUse",
      tool_name: "Task",
      tool_input: input,
      tool_response: { content: [{ type: "text", text: "done" }] },
    });
  }

  git(...args: string[]): RunResult {
    return this.spawn(`git ${args.join(" ")}`, ["git", ...args]);
  }
}

/** What a Stop hook answered: the block, or the carrying-on line as Stop feedback on Claude Code 2.1.163 or later. */
export function stopVerdict(stdout: string): { blocked: boolean; reason: string } {
  const out = stdout.trim();
  if (!out) return { blocked: false, reason: "" };
  try {
    const parsed = JSON.parse(out) as {
      decision?: string;
      reason?: string;
      hookSpecificOutput?: { additionalContext?: string };
    };
    const feedback = parsed.hookSpecificOutput?.additionalContext;
    return {
      blocked: parsed.decision === "block" || typeof feedback === "string",
      reason: parsed.reason ?? feedback ?? "",
    };
  } catch {
    return { blocked: false, reason: out };
  }
}

export const clip = (s: string, n = 400) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}...` : flat;
};

export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(word) ? word : `"${word.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * A project as a person brings it: the Claude install with its shipped
 * .gitignore, in a git repository with one commit. "code" adds the brownfield
 * fixture's source; "empty" has none.
 */
const projects: string[] = [];

export function createScopeProject(shape: "code" | "empty"): { proj: string; host: ScopeHost } {
  const proj = setupIntegrationProject({ noAidlcDocs: true, stripEnvScope: true, withBrownfieldStub: shape === "code" });
  projects.push(proj);
  copyFileSync(join(REPO_ROOT, "dist", "claude", ".gitignore"), join(proj, ".gitignore"));
  const host = new ScopeHost(proj);
  host.git("init", "-q", "-b", "main");
  host.git("add", "-A");
  host.git("commit", "-q", "-m", "Before AI-DLC");
  return { proj, host };
}

// ---------------------------------------------------------------------------
// The person
// ---------------------------------------------------------------------------

export class PersonScript {
  readonly ledger: PersonTurnLedger;
  readonly said: string[] = [];

  constructor(readonly host: ScopeHost) {
    this.ledger = new PersonTurnLedger(host.proj);
  }

  /** The person types a reply in the chat; returns what the host's hooks told the agent (ScopeHost.typed). */
  say(words: string): string {
    this.ledger.sent(words);
    this.said.push(words);
    return this.host.typed(words);
  }

  /** The person picks an option in the host's picker; where the host has none, they type it. */
  pick(question: string, options: string[], label: string): void {
    if (!this.host.picker) {
      this.say(label);
      return;
    }
    // A picker submission carries exactly one pick.
    this.ledger.sent(label, 1);
    this.said.push(label);
    this.host.picked(question, options, label);
  }
}

// ---------------------------------------------------------------------------
// The agent stand-in
// ---------------------------------------------------------------------------

/** A step the run could not take: the message names it, the trace shows how it got there. */
export class ScopeRunStuck extends Error {
  /** The run up to where it stuck, for a caller that reads what happened. */
  run?: ScopeRun;
}

/** The engine or a guard refused a step; `refusal` is what it said. */
export class ScopeRunRefused extends ScopeRunStuck {
  constructor(message: string, readonly refusal: string) {
    super(message);
  }
}

/** A refusal came back after the stand-in took the step it named, or named none. */
export class ScopeRunDeadlock extends ScopeRunStuck {
  constructor(message: string, readonly refusal: string) {
    super(message);
  }
}

/** A refusal's identity across retries: its words without ids, digests, paths' hex or counts. */
export function refusalSignature(said: string): string {
  return said.split("\n")[0]
    .replace(/[0-9a-f]{8,}/gi, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** The guard-recovery ask a refusal carries on its last JSON line, when it has one. */
export function recoveryAsk(said: string): Directive | null {
  // The ask is a line of its own, the whole output, or a line inside an `error` string.
  const whole = parseJson(said) as Directive | null;
  const inner = typeof whole?.error === "string" ? whole.error : "";
  for (const line of [...said.trim().split("\n"), ...inner.split("\n")].reverse()) {
    const d = parseJson(line) as Directive | null;
    if (d?.kind === "ask" && d.ask_type === "guard-recovery") return d;
  }
  return whole?.kind === "ask" && whole.ask_type === "guard-recovery" ? whole : null;
}

/**
 * Remedies the stand-in can carry out, in the order its person prefers them.
 * Any other remedy (request-changes needs feedback the scope run never gives)
 * stops the run as the stand-in's limit, never as the engine's deadlock.
 */
export const REMEDY_PREFERENCE = [
  "finish-unit-step", "produce-stage-output", "present-findings-at-gate", "present-approval-gate",
  "start-recovery-review", "request-review",
];

/** Where the agent handed the turn to the person, and whether the Stop hook let it. */
export interface Handoff {
  what: string;
  stage: string;
  blocked: boolean;
  reason: string;
}

/**
 * What the person answers at each kind of question. Overridable per run. An
 * answer that is one of the offered options is a pick; anything else is the
 * person typing their own words.
 */
export interface PersonAnswers {
  approve(stage: string, unit: string | null): string;
  questionMode(stage: string): string;
  question(stage: string): string;
  summary(stage: string): string;
  /** Their answer to the learnings question, asked only after a correction. */
  learnings(stage: string): string;
  /** A correction they made in the stage that would apply next time: unset, the learnings step asks nothing. */
  correction?(stage: string): string | undefined;
  plan(unit: string | null): string;
  autonomy(): "Continue automatically" | "Review each checkpoint";
  verificationCommand(): string;
  checkpoint(unit: string, kind: string): string;
  /** Who builds a plan of two or more Units, asked as Inception ends. */
  staffing(): string;
  /** The answer to "where does this new work go?": unset means the run never expects it. */
  newWork?(description: string): string;
  /** The person stops at this open gate for today instead of answering it. */
  stopAt?(stage: string): boolean;
}

export const PLAIN_ANSWERS: PersonAnswers = {
  approve: () => "Approve",
  questionMode: () => "Guide me",
  question: () => "A",
  summary: () => "Looks correct",
  learnings: () => "No",
  plan: () => "Approve Plan",
  autonomy: () => "Review each checkpoint",
  verificationCommand: () => "Approve",
  checkpoint: () => "Approve",
  staffing: () => "Just me",
};

const RECORD_PREFIX = /^aidlc\/spaces\/[^/]+\/intents\/[^/]+\//;

/** The detour when picked-up work answers that it is paused: the person has to ask to resume again. */
const RESUME_AGAIN = "the person picked their parked work and was told to resume it again";

export interface StandInOptions {
  answers?: Partial<PersonAnswers>;
  /** The Units Units Generation writes, in dependency order. */
  units?: string[];
  /**
   * A person move after a stage's approval: the person types something new.
   * Return the directive the agent then acts on, or nothing to carry on.
   */
  afterApproval?: (stage: string, agent: AgentStandIn) => Directive | undefined;
  /** Extra writes during a Unit's code generation; returns the paths to claim in its manifest. */
  onCode?: (unit: string, agent: AgentStandIn) => string[];
  /**
   * The code repos a Unit's code goes in: each repo's name in repos.json and
   * its folder relative to the project (the name, unless mapped elsewhere).
   * Unset writes the code in the workspace.
   */
  codeRepo?: (unit: string) => Array<{ repo: string; folder?: string }> | undefined;
  /** The manifest gives each repo's files by their path from the workspace (a live agent's slip), not from the repo. */
  manifestFromWorkspace?: boolean;
  /** After the person approves a Unit's checkpoint. */
  afterCheckpoint?: (unit: string, kind: string, agent: AgentStandIn) => void;
  /** After a stage's review verdict is recorded, before its completion. */
  afterReview?: (stage: string, unit: string | null, agent: AgentStandIn) => void;
  /** While a code plan's approval waits, before the person answers. */
  beforePlanAnswer?: (unit: string | null, agent: AgentStandIn) => void;
  /** At a stage's open gate, after it opened and before the person answers. */
  atGate?: (stage: string, unit: string | null, agent: AgentStandIn) => void;
  /** Follow each refusal's named step instead of stopping (the guard matrix). */
  followRefusals?: boolean;
  /**
   * Take a step whose look at the team's repositories did not come back once more, after the person's /aidlc
   * (look-again.ts): on unless false, and never on an unattended host. False for a case that keeps a repository
   * unreachable, broken or slow on purpose, reads an offer or a question the engine puts once, or counts the looks.
   */
  lookAgain?: boolean;
  /** The drive returns when the person stops for the day, before their next chat; `resume` carries on from there. */
  pauseAtStop?: boolean;
  /** The drive returns at the first directive this picks, before the stand-in acts on it. */
  until?: (d: Directive) => boolean;
  /** What a stage's body writes to one of its files instead of the stand-in's own text. */
  artifactText?: (path: string, stage: string) => string | undefined;
}

/**
 * How the stand-in reads typed words against the offered choices: the choice
 * the words name (ignoring case), else the first choice. The person's words
 * themselves reach the record through the human-turn hook, not this reading.
 */
export function readChoice(words: string, options: string[]): string {
  if (options.includes(words)) return words;
  const number = /^\s*(\d+)\b/.exec(words);
  if (number && Number(number[1]) >= 1 && Number(number[1]) <= options.length) return options[Number(number[1]) - 1];
  const lower = words.toLowerCase();
  return options.find((o) => lower.includes(o.toLowerCase())) ?? options[0];
}

export class AgentStandIn {
  readonly directives: Directive[] = [];
  /** The run-stage directives whose stage body the stand-in ran. */
  readonly worked: Directive[] = [];
  /** Follow a refusal's named step instead of stopping at it (the guard matrix). */
  followRefusals = false;
  /** Every refusal the run met, and the step taken after it. */
  readonly refusalsMet: { said: string; signature: string; took: string }[] = [];
  /** The last review pass recorded, per stage and Unit. */
  private readonly reviews = new Map<string, { reviewer: string; iteration: number }>();
  /** Checkpoint repairs already taken, by Unit and what was missing. */
  readonly repaired = new Set<string>();
  /** Steps an engine refusal sent the agent round by, outside the guards. */
  readonly detours: string[] = [];
  /** Every question put to the person, with the Unit in hand when it was asked. */
  readonly asked: { what: string; stage: string; unit: string | null }[] = [];
  private unitInHand: string | null = null;
  /** Each Unit's code plan, as written. */
  readonly plans = new Map<string, string>();
  readonly handoffs: Handoff[] = [];
  readonly started: string[] = [];
  readonly units: string[];
  answers: PersonAnswers;
  readonly afterApproval?: StandInOptions["afterApproval"];
  readonly hooks: Pick<StandInOptions, "onCode" | "codeRepo" | "manifestFromWorkspace" | "afterCheckpoint" | "afterReview" | "beforePlanAnswer" | "atGate" | "artifactText">;
  /** Each time an engine step sent the agent to repair the units block: where, and how many questions came before. */
  readonly unitsBlockRepairs: { where: string; asked: number }[] = [];
  // Each time the stage's checks handed the agent their findings first.
  readonly checksSteps: { stage: string; where: string }[] = [];
  private steps = 0;
  /** A directive a person move produced, acted on before the next `next`. */
  private pending: Directive | undefined;
  private stopped = new Set<string>();
  /** The person just picked their work from the work question. */
  private pickedWork = false;
  /** What `park` answered each time the person stopped for the day. */
  readonly parks: Directive[] = [];
  private readonly pauseAtStop: boolean;
  private readonly until?: StandInOptions["until"];
  private paused = false;
  private readonly lookAgain: boolean;

  constructor(
    readonly host: ScopeHost,
    readonly person: PersonScript,
    options: StandInOptions = {},
  ) {
    this.answers = { ...PLAIN_ANSWERS, ...options.answers };
    this.units = options.units ?? ["core"];
    this.afterApproval = options.afterApproval;
    this.hooks = {
      onCode: options.onCode, codeRepo: options.codeRepo, manifestFromWorkspace: options.manifestFromWorkspace,
      afterCheckpoint: options.afterCheckpoint,
      afterReview: options.afterReview, beforePlanAnswer: options.beforePlanAnswer, atGate: options.atGate,
      artifactText: options.artifactText,
    };
    this.followRefusals = options.followRefusals ?? false;
    this.pauseAtStop = options.pauseAtStop ?? false;
    this.until = options.until;
    this.lookAgain = options.lookAgain ?? true;
  }

  /**
   * A backquoted command the engine names on the host's tree, captured:
   * `bun <dir>/tools/<dev>`, or `aidlc <installed>` where a release set the
   * project up.
   */
  private named(dev: string, installed = dev): RegExp {
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    const prefix = this.host.launcher === null
      ? `bun (?:--config=\\S+ --no-env-file |"--config=[^"\\s]+" --no-env-file )?${literal(`${this.host.dir}/tools/`)}${dev}`
      : `${literal("aidlc ")}${installed}`;
    return new RegExp(`\`(${prefix})\``);
  }

  /** One of the agent's own tool calls, as the stage names it: the tool's file on a tree, its dispatcher route on an install. */
  private tool(file: string, route: string, args: string): RunResult {
    const head = this.host.launcher === null ? `${this.host.bunWords().join(" ")} ${this.host.dir}/tools/${file}` : `aidlc engine ${route}`;
    return this.host.bash(args ? `${head} ${args}` : head);
  }

  /**
   * Act on a print the engine answered a person's line with: run the command it
   * names exactly as given. Returns true when the print says to stop, so the
   * turn ends there and the person speaks next.
   */
  actOnPrint(d: Directive): boolean {
    const message = String(d.message ?? "");
    const command = this.named("[^`]+").exec(message);
    if (command) {
      const res = this.host.bash(command[1]);
      const out = parseJson(res.stdout);
      if (res.status !== 0 || out?.kind === "error") this.fail(`${command[1]} was refused: ${clip(res.stdout + res.stderr, 1200)}`, d);
    }
    return /\bstop\b/i.test(message);
  }

  /**
   * The agent's knowledge for a step that says the units block cannot be read:
   * write the block again from the Units it wrote in unit-of-work.md. True when
   * the words named that step.
   */
  repairUnitsBlockIfNamed(said: string, where: string): boolean {
    if (!/unit-of-work-dependency\.md cannot be read/.test(said)) return false;
    const rel = `${activeRecord(this.host.proj).dir.slice(this.host.proj.length + 1)}/inception/units-generation/unit-of-work-dependency.md`;
    this.host.write(rel, unitArtifactText(rel, this.units) ?? "");
    this.unitsBlockRepairs.push({ where, asked: this.asked.length });
    return true;
  }

  /** The person types a line into the chat; a slash command goes to `next` as the skill forwards it. */
  personTypes(line: string): Directive {
    this.host.sessionStartIfNew();
    const told = this.person.say(line);
    const args = line.trim().startsWith("/aidlc") ? commandWords(line.trim().slice("/aidlc".length)) : [line];
    return this.fromTurn(told) ?? this.next(...args);
  }

  /**
   * The step a host's person-turn hook set for the agent, when it set one
   * (Kiro): the reply of a `next` the hook already ran, which the agent acts on
   * instead of calling `next` again, or the exact first call it named, which the
   * agent runs as written.
   */
  fromTurn(told: string): Directive | null {
    const ran = /--- DIRECTIVE ---\n([\s\S]*?)\n--- END DIRECTIVE ---/.exec(told)?.[1];
    if (ran !== undefined) {
      const d = parseJson(ran) as Directive | null;
      if (!d) this.fail(`the hook's step was no directive: ${clip(ran, 800)}`);
      this.directives.push(d);
      this.heard(d);
      return d;
    }
    const first = /Your first tool call is exactly the call below[^\n]*\n\n([^\n]+)\n/.exec(told)?.[1];
    return first === undefined ? null : this.follow(this.host.bash(first.trim()));
  }

  /**
   * The id of the person's latest message, as the human-turn hook's context
   * line names it to the agent: what a setter or a review they asked for names
   * (--message).
   */
  latestMessageId(): string {
    const turn = auditEvents(this.host.proj)
      .filter((e) => e.event === "HUMAN_TURN" && field(e.block, "Message Id") !== null).at(-1);
    const id = turn === undefined ? null : field(turn.block, "Message Id");
    if (id === null) this.fail("no message of the person's is on record for the setter to name");
    return id;
  }

  fail(message: string, directive?: Directive): never {
    const tail = this.host.trace.slice(-25).join("\n");
    const shown = directive ? `\nlast directive: ${clip(JSON.stringify(directive), 1500)}` : "";
    throw new ScopeRunStuck(`${message}${shown}\n--- last host calls ---\n${tail}`);
  }

  /** A refusal of a step the stand-in took: stop, carrying the engine's words. */
  refused(step: string, said: string): never {
    const tail = this.host.trace.slice(-25).join("\n");
    throw new ScopeRunRefused(`${step} was refused: ${clip(said, 1500)}\n--- last host calls ---\n${tail}`, said);
  }

  /** Kinds of hand-off whose turn-ending Stop check already ran, per phase. */
  private stopChecked = new Set<string>();
  /** Check every hand-off's Stop, not one per kind and phase. */
  checkEveryStop = false;

  /**
   * The agent asks the person. On Claude Code a structured question is an
   * AskUserQuestion picker whose answer comes back inside the same turn, so
   * the person picks (or types their own words) with no Stop between.
   * Harnesses that show numbered prose (Kiro CLI, Copilot, opencode, Codex
   * without request_user_input) end the turn at the question instead, and the
   * same Stop hook must let it end. That turn-ending check runs once per kind
   * of question in each phase: the Stop hook's own rules are owned by
   * tests/integration/t121-stop-hook-enforce.test.ts; here it is the wiring.
   */
  askPerson(what: string, stage: string, question: string, options: string[], words: string): string {
    this.asked.push({ what, stage, unit: this.unitInHand });
    const phase = sourceStage(stage)?.phase ?? "";
    const key = `${what} ${phase}`;
    if (this.checkEveryStop || !this.stopChecked.has(key)) {
      this.stopChecked.add(key);
      this.handoffs.push({ what, stage, ...this.host.stop() });
    }
    if (options.includes(words)) this.person.pick(question, options, words);
    else this.person.say(words);
    return readChoice(words, options);
  }

  /** Engine command that must succeed; returns parsed JSON when it printed JSON. */
  must(...args: string[]): Record<string, unknown> {
    const res = this.host.engine(...args);
    const out = parseJson(res.stdout);
    if (res.status !== 0 || out?.kind === "error" || out?.kind === "ask") {
      this.refused(`engine ${args.slice(0, 3).join(" ")}`, `${res.stdout}${res.stderr}`);
    }
    this.heard(out);
    return out ?? {};
  }

  /** Lines the engine hands the agent to tell the person about a change. */
  readonly notices: string[] = [];
  heard(out: Record<string, unknown> | null | undefined): void {
    const lines = out?.change_notices;
    if (Array.isArray(lines)) this.notices.push(...lines.map(String));
  }

  /**
   * `orchestrate report`: the engine either records it (print or done) or
   * answers with something the stand-in must act on, which a scope run treats
   * as a refusal and stops on, showing what the engine said.
   */
  report(stage: string, ...args: string[]): Record<string, unknown> {
    const res = this.host.engine("orchestrate", "report", "--stage", stage, ...args);
    const out = parseJson(res.stdout);
    if (res.status !== 0 || !out || (out.kind !== "print" && out.kind !== "done")) {
      this.refused(`report ${stage} ${args.join(" ")}`, `${res.stdout}${res.stderr}`);
    }
    // The stage's checks found something before its gate opened: the agent
    // leaves the stand-in's documents as they are and runs the same report.
    if (this.checksStepIfNamed(out, stage, "gate")) return this.report(stage, ...args);
    this.heard(out);
    return out;
  }

  /**
   * The step the stage's checks hand the agent before the review or the gate
   * (completionChecksStep): the stand-in's documents are what its scope run
   * means them to be, so it runs the same command again, which goes on. True
   * when the reply was that step.
   */
  checksStepIfNamed(reply: Record<string, unknown> | null, stage: string, where: string): boolean {
    if (reply?.kind !== "print" || !/^Before the (review|approval), this stage's checks ran on its documents\./.test(String(reply.message ?? ""))) {
      return false;
    }
    this.checksSteps.push({ stage, where });
    return true;
  }

  /**
   * `next`, following load-steering continuations as the skill does. A step whose look at the team's repositories
   * did not come back is taken once more after the person's /aidlc (look-again.ts), unless the stand-in was made with
   * `lookAgain: false` or its host runs unattended.
   */
  next(...args: string[]): Directive {
    const first = this.taken(() => this.follow(this.host.engine("orchestrate", "next", ...args)));
    if (!this.lookAgain || !looksAgainIn(this.host.env)) return first.step;
    return lookedAgain(first, () => this.taken(() =>
      this.fromTurn(this.person.say("/aidlc")) ?? this.follow(this.host.engine("orchestrate", "next", ...args))), args, this.host.proj);
  }

  /** A step, and every directive it printed on the way to it, that one last. */
  private taken(step: () => Directive): Taken<Directive> {
    const from = this.directives.length;
    const d = step();
    return { step: d, passed: this.directives.slice(from) };
  }

  /** The directive a `next` printed, after its load-steering continuations. */
  private follow(first: RunResult): Directive {
    let res = first;
    let drafted = false;
    for (let i = 0; i < 50; i++) {
      const d = parseJson(res.stdout) as Directive | null;
      if (!d) this.fail(`next printed no directive (${res.status}): ${clip(res.stdout + res.stderr, 1200)}`);
      if (d.kind !== "load-steering") {
        this.directives.push(d);
        this.heard(d);
        // The agent's draft of a commit message, said to nobody, before the question that ends in the
        // commit: it leaves the message the file holds and runs next, as the step says.
        if (d.kind === "print" && typeof d.commit_message_file === "string" && !drafted) {
          drafted = true;
          res = this.host.engine("orchestrate", "next");
          continue;
        }
        return d;
      }
      const cont = typeof d.next === "string" ? d.next : null;
      if (!cont) this.fail("load-steering without a continue command", d);
      res = this.host.bash(cont);
    }
    this.fail("load-steering did not end");
  }

  /** The person's first message: a request, perhaps with flags, typed into /aidlc. */
  begin(request: string, flags: string[]): Directive {
    this.host.sessionStart("startup");
    const told = this.person.say(`/aidlc ${[...flags, request].join(" ")}`);
    return this.createFromPrint(this.fromTurn(told) ?? this.next(...flags, request));
  }

  /** A print that names `intent create`: create the work with a short label, then `next`. */
  createFromPrint(first: Directive): Directive {
    let d = first;
    for (let i = 0; i < 5 && d.kind === "print"; i++) {
      const message = String(d.message ?? "");
      const create = this.named("aidlc\\.ts engine intent create [^`]+", "engine intent create [^`]+").exec(message);
      if (!create) break;
      const line = create[1].replace(/--label (?:"[^"]*"|'[^']*')/, '--label "scope run"');
      let res = this.host.bash(line);
      const said = res.stdout + res.stderr;
      // Plan approval off is the person's own call: create refuses the flag and
      // names the setting command, which takes a reply from the person after
      // the work exists. So they say it again, and the agent runs it.
      const setting = this.named("aidlc-utility\\.ts config-change --guard\\.plan-approval off").exec(said)?.[1];
      if (res.status !== 0 && setting && /\s--plan-approval off\b/.test(line)) {
        this.detours.push("plan approval off typed with the request: the person had to say it again");
        res = this.host.bash(line.replace(/\s--plan-approval off\b/, ""));
        if (res.status === 0) {
          this.person.say("turn plan approval off for this");
          const set = this.host.bash(setting);
          if (set.status !== 0) this.fail(`${setting} failed: ${clip(set.stdout + set.stderr, 1200)}`, d);
        }
      }
      if (res.status !== 0) this.fail(`intent create failed: ${clip(res.stdout + res.stderr, 1200)}`, d);
      d = this.next();
    }
    return d;
  }

  /** Drive until the engine says done with nothing more to do. */
  drive(first: Directive): Directive {
    let d = first;
    const seen = new Map<string, number>();
    while (true) {
      if (this.until?.(d)) return d;
      if (++this.steps > 600) this.fail("over 600 directives without done", d);
      // A Unit's question step before the wave is a step of its own, not the Unit's build.
      const key = `${String(d.kind)} ${String(d.stage ?? d.ask_type ?? "")} ${String(d.unit ?? "")} ${JSON.stringify(d.construction_checkpoint ?? d.plan_approval ?? d.gate ?? "")}${d.questions_only === true ? " questions" : ""}`;
      const times = (seen.get(key) ?? 0) + 1;
      seen.set(key, times);
      if (times > 3) {
        const why = `the same step came back ${times} times without progress`;
        if (this.followRefusals && this.refusalsMet.length > 0) throw new ScopeRunDeadlock(why, this.refusalsMet.at(-1)!.said);
        this.fail(why, d);
      }
      try {
        this.step(d);
      } catch (error) {
        if (!(error instanceof ScopeRunRefused) || error instanceof ScopeRunDeadlock || !this.followRefusals) throw error;
        this.followRefusal(error.refusal);
      }
      if (this.paused) return d;
      if (d.kind === "done" && d.workflow_continues !== true && !this.pending) return d;
      d = this.pending ?? this.next();
      this.pending = undefined;
    }
  }

  /**
   * Take the step a refusal names, as an agent and the person would: the
   * person picks a remedy the engine offers now, or the agent runs the one
   * command it names; then `next` again. A refusal that names no step, or comes
   * back after its step was taken, is a dead end for the person.
   */
  followRefusal(said: string): void {
    const signature = refusalSignature(said);
    if (this.refusalsMet.some((r) => r.signature === signature)) {
      this.refusalsMet.push({ said, signature, took: "none: it came back" });
      throw new ScopeRunDeadlock(`a refusal came back after its step was taken: ${clip(said, 800)}`, said);
    }
    const ask = recoveryAsk(said);
    if (ask) {
      const remedies = ((ask.remedies as { op: string; action?: string; executableNow?: boolean; interaction?: string; command?: string }[] | undefined) ?? [])
        .filter((r) => r.executableNow === true);
      if (remedies.length === 0) {
        this.refusalsMet.push({ said, signature, took: "none: no remedy can be taken now" });
        throw new ScopeRunDeadlock(`a refusal offered no remedy that can be taken now: ${clip(said, 800)}`, said);
      }
      const remedy = remedies.filter((r) => REMEDY_PREFERENCE.includes(r.op))
        .sort((a, b) => REMEDY_PREFERENCE.indexOf(a.op) - REMEDY_PREFERENCE.indexOf(b.op))[0];
      if (!remedy) {
        this.refusalsMet.push({ said, signature, took: "none: no remedy the stand-in can carry out" });
        this.fail(`a refusal offered only remedies the stand-in cannot carry out (${remedies.map((r) => r.op).join(", ")}): ${clip(said, 800)}`);
      }
      const stage = String(ask.stage ?? "");
      const unit = typeof ask.unit === "string" ? ask.unit : null;
      // The agent's own work is no question: it takes the way on with no pick.
      if (ask.agent_work !== true) {
        this.askPerson("guard recovery", stage, String(ask.question ?? ""), remedies.map((r) => r.op), remedy.op);
        this.must("log", "answer", "--stage", stage, "--checkpoint", "guard-recovery", "--details", remedy.op,
          ...(unit ? ["--unit", unit] : []));
      }
      this.refusalsMet.push({ said, signature, took: `remedy ${remedy.op}` });
      // The remedy's interaction, as the skill's guard-recovery execution says.
      // A step the remedy takes that is refused in turn is followed the same way.
      try {
        if (remedy.interaction === "command") {
          if (!remedy.command) this.fail(`remedy ${remedy.op} is a command with no command`);
          const ran = this.host.bash(remedy.command);
          if (ran.status !== 0) this.refused(`remedy ${remedy.op}`, `${ran.stdout}${ran.stderr}`);
          const out = parseJson(ran.stdout) as Directive | null;
          if (out && typeof out.kind === "string" && out.kind !== "print" && out.kind !== "done") this.pending = out;
        } else if (remedy.op === "start-recovery-review" || remedy.op === "request-review") {
          this.reviewAgain(stage, unit);
        } else if (remedy.op === "present-approval-gate" || remedy.op === "present-findings-at-gate") {
          // The stage's gate opens for the person.
          this.report(stage, "--result", "awaiting-approval");
        } else if (remedy.op === "finish-unit-step") {
          // The command the step names records the Unit's step done; `next`
          // then brings its checkpoint or the next step.
          const named = this.named("[^`]+").exec(String(remedy.action ?? ""))?.[1];
          if (!named) this.fail(`remedy ${remedy.op} named no command: ${clip(String(remedy.action ?? ""), 600)}`);
          const ran = this.host.bash(named);
          if (ran.status !== 0) this.refused(`remedy ${remedy.op}`, `${ran.stdout}${ran.stderr}`);
        } else if (remedy.op === "produce-stage-output") {
          // The stage's outputs (its code too), as its own step names them,
          // then the same report again.
          const step = [...this.directives].reverse().find((d) => d.kind === "run-stage" && d.stage === stage);
          if (!step) this.fail(`remedy ${remedy.op}: no step for ${stage} names its outputs`);
          if (stage === "code-generation") this.writeCode(step);
          for (const p of (step.produces as string[] | undefined) ?? []) {
            if (!existsSync(join(this.host.proj, p))) this.host.write(p, artifactText(p, stage));
          }
          this.report(stage, "--result", "awaiting-approval");
        }
      } catch (error) {
        if (!(error instanceof ScopeRunRefused) || error instanceof ScopeRunDeadlock) throw error;
        this.followRefusal(error.refusal);
      }
      return;
    }
    const named = this.named("[^`<>]+").exec(said)?.[1];
    if (named && !/\borchestrate(?:\.ts)? next\b/.test(named)) {
      const ran = this.host.bash(named);
      this.refusalsMet.push({ said, signature, took: named });
      if (ran.status !== 0) this.refused(named, `${ran.stdout}${ran.stderr}`);
      return;
    }
    if (named) {
      this.refusalsMet.push({ said, signature, took: "next" });
      return;
    }
    this.refusalsMet.push({ said, signature, took: "none: it named no step" });
    throw new ScopeRunDeadlock(`a refusal named no step to take: ${clip(said, 800)}`, said);
  }

  private step(d: Directive): void {
      const cp = d.construction_checkpoint as { unit?: unknown } | undefined;
      this.unitInHand = typeof d.unit === "string" ? d.unit : typeof cp?.unit === "string" ? cp.unit : null;
      switch (d.kind) {
        case "run-stage":
          this.runStage(d);
          break;
        case "ask":
          this.ask(d);
          break;
        case "done":
          // The end of the run, or a recorded step the next `next` follows.
          break;
        case "print": {
          // A print mid-run names one command to run exactly as given, then
          // the `next` to run again (for example, unpark then `next --resume`).
          const message = String(d.message ?? "");
          if (/intent create/.test(message)) {
            this.pending = this.createFromPrint(d);
            break;
          }
          if (!this.named("[^`]+").test(message)) this.fail("a print mid-run named no step to take", d);
          // The learnings step the step names comes first, when the person corrected the agent.
          const learningsAt = /take the learnings step[\s\S]*?report --stage (\S+) /.exec(message)?.[1];
          if (learningsAt !== undefined) this.learnings({ kind: "run-stage", stage: learningsAt });
          // The agent's own work the step names: the units block, from the Units it wrote.
          const repaired = this.repairUnitsBlockIfNamed(message, "next");
          if (!repaired || !/orchestrate(?:\.ts)? next`\.$/.test(message)) this.actOnPrint(d);
          this.pending = /next --resume/.test(message) ? this.next("--resume") : this.next();
          break;
        }
        case "parked":
          // Work picked up from the work question that answers it is paused:
          // the agent says so, and the person asks to resume again.
          if (!this.pickedWork) this.fail("the work was parked with no one asking", d);
          this.pickedWork = false;
          this.detours.push(RESUME_AGAIN);
          this.pending = this.personTypes("/aidlc --resume");
          break;
        default:
          this.fail(`no stand-in step for directive kind ${String(d.kind)}`, d);
      }
      if (d.kind !== "print" && d.kind !== "ask") this.pickedWork = false;
  }

  // --- stages -------------------------------------------------------------

  runStage(d: Directive): void {
    const stage = String(d.stage);
    const unit = typeof d.unit === "string" ? d.unit : null;
    if (!this.started.includes(stage)) this.started.push(stage);
    const policy = d.construction_policy as Record<string, unknown> | undefined;
    if (d.unit_gate) {
      this.unitGate(d);
      return;
    }
    if (d.swarm_checkpoint) this.fail("a swarm checkpoint is outside what the scope run drives", d);
    if (d.construction_checkpoint) {
      this.checkpoint(d);
      return;
    }
    if (policy?.completion_only === true) {
      this.report(stage, "--result", "awaiting-approval");
      this.report(stage, "--result", "approved");
      return;
    }
    if (policy?.offer_autonomy === true) {
      const choice = this.answers.autonomy();
      this.askPerson("autonomy", stage, "How should I continue building the remaining work?",
        ["Continue automatically", "Review each checkpoint"], choice);
      // The grant names the message the person chose in; going back to gated needs none.
      this.must("bolt", "set-autonomy", ...(choice === "Continue automatically"
        ? ["--mode", "autonomous", "--message", this.latestMessageId()]
        : ["--mode", "gated"]));
      return;
    }
    if (d.gate === "unresolved") {
      // The walking-skeleton stance is the agent's reading of the team's
      // practice; the stand-in's practice defers to the scope's own switch.
      // The protocol's form: report the stance alone, with no stage or result.
      this.must("orchestrate", "report", "--skeleton-stance", "scope-dependent");
      return;
    }
    if (d.wave) {
      this.wave(d);
      return;
    }
    const plan = d.plan_approval as { status?: string } | undefined;
    if (stage === "code-generation" && plan?.status && plan.status !== "approved") {
      this.writeCodePlan(d);
      return;
    }
    const produces = (d.produces as string[] | undefined) ?? [];
    const lead = String(d.lead_agent ?? "aidlc-developer-agent");
    // A stage interviews the person through its questions file; a stage that
    // requires summary confirmation has one even when produces does not list it.
    const listed = produces.find((p) => p.endsWith(`${stage}-questions.md`));
    const summaryStage = sourceStage(stage)?.summaryConfirmation === true;
    const questions = listed ?? (summaryStage && produces[0] ? `${dirname(produces[0])}/${stage}-questions.md` : undefined);
    if (d.questions_only === true) {
      // A Unit's questions before the stage's wave builds it: asked here; the
      // wave writes its documents.
      if (questions) this.askQuestions(d, questions);
      return;
    }
    const work = () => {
      if (stage === "code-generation") this.writeCode(d);
      for (const p of produces) {
        if (p === questions || existsSync(join(this.host.proj, p))) continue;
        this.host.write(p, this.hooks.artifactText?.(p, stage) ?? unitArtifactText(p, this.units) ?? artifactText(p, stage));
      }
    };
    if (d.gate_only === true || (d.gate === true && d.build_settled === true)) {
      // The gate is re-presented, or presented on the last Unit once every
      // Unit is built (stage by stage): the body and its review are settled.
      if ((d.protocol_modules as string[] | undefined)?.includes("learnings")) this.learnings(d);
      this.gate(d);
      return;
    }
    this.worked.push(d);
    if (unit) this.must("state", "unit", "start", "--stage", stage, "--unit", unit);
    if (stage === "reverse-engineering") this.reverseEngineering(d);
    else {
      // The conductor asks the person; a dispatched lead only writes (stage-protocol.md, "For subagent stages").
      if (questions && stage !== "code-generation") this.askQuestions(d, questions);
      if (d.mode === "subagent") this.host.task(lead, this.handoffPrompt(d), work);
      else work();
    }
    this.contributions(d);
    // The conductor records the discovery once the helpers' turns are back (practices-discovery.md, Step 5).
    if (stage === "practices-discovery") {
      this.must("state", "practices-event", "--type", "discovered", "--field", "Sources Scanned: none",
        "--field", "Drafts: team-practices.md, discovered-rules.md");
    }
    if (typeof d.reviewer === "string") this.review(d);
    if (unit) {
      this.must("state", "unit", "complete", "--stage", stage, "--unit", unit);
      if (d.gate !== true) return;
    }
    const routine = policy !== undefined && policy.human_completion_required === false;
    if (!routine && (d.protocol_modules as string[] | undefined)?.includes("learnings")) this.learnings(d);
    if (routine && d.gate === true) {
      this.report(stage, "--result", "awaiting-approval");
      this.report(stage, "--result", "approved");
      return;
    }
    this.gate(d);
  }

  /**
   * A stage-major wave (the construction protocol's per-unit batch waves):
   * each entry is built, reviewed at its iteration and completed with
   * `unit complete --wave`; then the loop runs `next` again, with no report.
   */
  wave(d: Directive): void {
    const stage = String(d.stage);
    this.worked.push(d);
    const entries = (d.wave as { entries: Array<Record<string, unknown>> }).entries;
    for (const entry of entries) {
      const unit = String(entry.unit);
      const produces = [...new Set([
        ...((entry.required_produces as string[] | undefined) ?? []),
        ...((entry.produces as string[] | undefined) ?? []),
      ])];
      // What this entry wrote, for the matrix's changes: an entry reads as the Unit's own body.
      this.worked.push({ ...d, unit, produces, wave: undefined });
      if (entry.build_required === true) {
        // As for a stage run alone: a stage that requires summary confirmation
        // interviews the person even when produces does not list the file.
        const questions = produces.find((p) => p.endsWith(`${stage}-questions.md`)) ??
          (sourceStage(stage)?.summaryConfirmation === true && produces[0] ? `${dirname(produces[0])}/${stage}-questions.md` : undefined);
        if (questions) this.askQuestions({ ...d, unit, wave: undefined }, questions);
        for (const p of produces) {
          if (p === questions || existsSync(join(this.host.proj, p))) continue;
          this.host.write(p, this.hooks.artifactText?.(p, stage) ?? unitArtifactText(p, this.units) ?? artifactText(p, stage));
        }
      }
      const reviewState = String(entry.review_state ?? "not-required");
      if (typeof d.reviewer === "string" && ["outstanding", "recovery-required"].includes(reviewState)) {
        this.reviewPass(stage, unit, d.reviewer, Number(entry.review_iteration ?? 1));
      }
      if (entry.completion_required === true) this.must("state", "unit", "complete", "--wave", "--stage", stage, "--unit", unit);
    }
  }

  /** A Unit or skeleton checkpoint: the person approves the verified, completed Unit. */
  checkpoint(d: Directive): void {
    const cp = d.construction_checkpoint as Record<string, unknown>;
    const stage = String(d.stage);
    const unit = String(cp.unit);
    const kind = String(cp.kind);
    const session = this.host.session;
    if (cp.command_authorized !== true) {
      const { intent, space } = activeRecord(this.host.proj);
      this.host.write(`aidlc/spaces/${space}/intents/${intent}/verification-command.txt`, "bun test test/\n");
      this.must("log", "decision", "--stage", stage, "--checkpoint", "verification-command",
        "--command-file", "verification-command.txt", "--session", session,
        "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes");
      const words = this.answers.verificationCommand();
      this.askPerson("verification command", stage, "Use this command to verify each completed Unit? `bun test test/`",
        ["Approve", "Request Changes"], words);
      this.must("log", "answer", "--stage", stage, "--checkpoint", "verification-command",
        "--command-file", "verification-command.txt", "--session", session, "--details", "Approve");
      this.must("state", "set-construction-verification-command", "--command-file", "verification-command.txt");
      return;
    }
    if (cp.ready !== true) {
      // The protocol's repair for stale review evidence is one recovery review,
      // at the pass the checkpoint's re-review names (else the next one);
      // anything else, or a second time, is the engine's.
      const errors = (cp.errors as string[] | undefined) ?? [];
      const said = JSON.stringify({ error: `Construction checkpoint is not ready: ${errors.join(" ")}` });
      const stale = errors.filter((e) => /review evidence/.test(e)).map((e) => e.split(":")[0]);
      const repair = `${unit} ${errors.join(" ")}`;
      if (stale.length === 0 || this.repaired.has(repair)) this.refused(`the ${unit} checkpoint`, said);
      this.repaired.add(repair);
      const named = cp.rereview as { stage?: string; iteration?: number } | null | undefined;
      for (const reviewed of stale) {
        this.reviewAgain(reviewed, unit, false, named?.stage === reviewed ? named.iteration : undefined);
      }
      return;
    }
    if (cp.verified !== true) {
      this.must("bolt", "checkpoint", "--action", "verify", "--unit", unit, "--kind", kind);
      return;
    }
    if (cp.human_required === false) {
      this.must("bolt", "checkpoint", "--action", "approve", "--unit", unit, "--kind", kind);
      return;
    }
    if ((d.protocol_modules as string[] | undefined)?.includes("learnings")) this.learnings(d);
    this.must("bolt", "checkpoint", "--action", "ask", "--unit", unit, "--kind", kind, "--session", session);
    const words = this.answers.checkpoint(unit, kind);
    this.askPerson(`${kind} checkpoint`, stage, `Verified with \`bun test test/\` (exit 0). Approve this completed ${unit}?`,
      ["Approve", "Request Changes"], words);
    if (/\breview/i.test(words) && !/^approve\b/i.test(words)) {
      // The person asks for another review before they decide.
      for (const reviewed of (cp.stages as string[] | undefined) ?? [stage]) this.reviewAgain(reviewed, unit, true);
      return;
    }
    this.must("bolt", "checkpoint", "--action", "approve", "--unit", unit, "--kind", kind,
      "--session", session, "--user-input", "Approve");
    this.hooks.afterCheckpoint?.(unit, kind, this);
  }

  /**
   * Reverse Engineering's pipeline: snapshot the source, the developer's scan
   * handoff, then the code knowledge base staged, checked and published, with
   * a link receipt for each agent the directive lists.
   */
  reverseEngineering(d: Directive): void {
    const produces = (d.produces as string[] | undefined) ?? [];
    const store = produces[0]?.match(/codekb\/([^/]+)\//);
    if (!store) this.fail("reverse-engineering names no code knowledge base", d);
    const repo = store[1];
    const links = ((d.pipeline as { links?: string[] } | undefined)?.links) ?? ["aidlc-developer-agent"];
    const { intent, space } = activeRecord(this.host.proj);
    const record = `aidlc/spaces/${space}/intents/${intent}`;
    this.host.engine("workspace", "codekb-scope-diff", "--repo", repo);
    const snap = parseJson(this.tool("aidlc-utility.ts codekb-snapshot", "workspace codekb-snapshot", `--repo ${repo} --paths ./ --json`).stdout);
    if (!snap?.source_fingerprint) this.fail("codekb snapshot printed no source fingerprint", d);
    const scan = `${record}/inception/reverse-engineering/developer-scan.md`;
    const synthesise = () => {
      const minted = this.host.engine("workspace", "codekb-scope-diff", "--repo", repo, "--mint", "--paths", "./").stdout.trim();
      const staged = `${record}/.aidlc-engine/codekb-stage-${repo}`;
      for (const p of produces) {
        const name = basename(p);
        this.host.write(`${staged}/${name}`, codekbText(name, intent, minted));
      }
      const check = this.host.engine("workspace", "codekb-scope-diff", "--repo", repo, "--check", `${staged}/reverse-engineering-timestamp.md`);
      if (!/VALID/.test(check.stdout)) this.fail(`staged timestamp is not VALID: ${clip(check.stdout + check.stderr)}`, d);
      this.host.engine("workspace", "codekb", "--repo", repo);
      const published = this.tool(
        "aidlc-utility.ts codekb-publish",
        "workspace codekb-publish",
        `--repo ${repo} --staged ${staged}/ --paths ./ ` +
          `--expect-store ${String(snap.store_generation)} --expect-source ${String(snap.source_fingerprint)} --json`,
      );
      if (published.status !== 0) this.fail(`codekb publish refused: ${clip(published.stdout + published.stderr, 1200)}`, d);
    };
    const [first, ...rest] = links;
    this.host.task(first, "Scan the code", () => {
      this.host.write(scan, DEVELOPER_SCAN);
      if (rest.length === 0) synthesise();
    });
    this.tool("aidlc-log.ts link", "log link", `--stage reverse-engineering --link ${first} --artifact "${scan}"`);
    for (const link of rest) {
      this.host.task(link, "Write the code knowledge base", synthesise);
      this.tool("aidlc-log.ts link", "log link", `--stage reverse-engineering --link ${link}`);
    }
  }

  /**
   * On a subagent or mob stage with collaborators, each support agent is
   * dispatched and writes its contribution file beside the stage's outputs.
   */
  contributions(d: Directive): void {
    const supports = (d.support_agents as string[] | undefined) ?? [];
    const produces = (d.produces as string[] | undefined) ?? [];
    if (supports.length === 0 || (d.mode !== "subagent" && d.mode !== "mob") || !produces[0]) return;
    for (const agent of supports) {
      this.host.task(agent, `Contribute to ${String(d.stage)}`, () =>
        this.host.write(`${dirname(produces[0])}/contributions/${agent}.md`,
          `**Collaborator:** ${agent}\n\n## Contribution\n\n- Reviewed the draft; nothing to add.\n\n## Positions\n\nNone\n`));
    }
  }

  /** Practices Discovery promotes the approved drafts before the approval is reported. */
  promotePractices(d: Directive): void {
    const produces = (d.produces as string[] | undefined) ?? [];
    const team = produces.find((p) => p.endsWith("team-practices.md"));
    const rules = produces.find((p) => p.endsWith("discovered-rules.md"));
    if (!team || !rules) this.fail("practices-discovery names no drafts", d);
    this.must("state", "practices-promote", "--team-practices", team, "--discovered-rules", rules,
      "--affirming-user", "the person");
  }

  askQuestions(d: Directive, questions: string): void {
    const stage = String(d.stage);
    const unit = typeof d.unit === "string" ? ["--unit", d.unit] : [];
    // A stage done again over answers already on file (its output was lost)
    // does not ask them again: the answers stand.
    const path = join(this.host.proj, questions);
    if (existsSync(path) && /^\[Answer\]:[ \t]*\S/m.test(readFileSync(path, "utf-8"))) return;
    this.host.write(questions, questionsText(stage, ""));
    let answer: string;
    if (String(d.answer_mode_note ?? "").includes("choosing for them")) {
      // The person left the questions to the agent for the later stages too:
      // the step says to choose for them, and the answer stands on that.
      answer = "A";
      this.host.write(questions, questionsText(stage, answer));
      this.must("log", "answer", "--stage", stage, "--details", `Q1: ${answer}`, "--on-instruction", ...unit);
    } else {
      this.must("log", "decision", "--stage", stage, "--decision", "How would you like to answer the questions?",
        "--options", "Guide me,I'll edit the file,Chat", ...unit);
      const words = this.answers.questionMode(stage);
      const mode = this.askPerson("question mode", stage, "How would you like to answer the questions?",
        ["Guide me", "I'll edit the file", "Chat"], words);
      // The stand-in's reading of their own words, where a live agent reads
      // them: words that name the later stages leave the questions to it.
      if (/later stages/i.test(words)) {
        const theirs = messageStore().listMessages(this.host.proj)
          .filter((message) => lib().personsWordsText(message.words ?? message.text) === words).at(-1);
        if (!theirs) this.fail(`no message record holds the person's words: ${words}`, d);
        this.must("log", "answer", "--stage", stage, "--details", "Use your recommendations", "--later-stages",
          "--on-instruction", "--message", theirs.id, ...unit);
        answer = "A";
        this.host.write(questions, questionsText(stage, answer));
        this.must("log", "answer", "--stage", stage, "--details", `Q1: ${answer}`, "--on-instruction", ...unit);
      } else {
        this.must("log", "answer", "--stage", stage, "--details", mode, ...unit);
        this.must("log", "decision", "--stage", stage, "--decision", "Question 1", "--options", "A,B,X", ...unit);
        answer = this.askPerson("question", stage, "Which option fits?", ["A", "B", "X"], this.answers.question(stage));
        this.host.write(questions, questionsText(stage, answer));
        this.must("log", "answer", "--stage", stage, "--details", answer, ...unit);
      }
    }
    const ceremony = d.ceremony as Record<string, string> | undefined;
    if (ceremony?.summary_confirmation === "on" && sourceStage(stage)?.summaryConfirmation) {
      this.host.write(questions, questionsText(stage, answer, ""));
      this.must("log", "decision", "--stage", stage, "--checkpoint", "summary-confirmation",
        "--questions-file", questions, "--decision", "Does this all look correct before I generate the artifact?",
        "--options", "Looks correct,Request changes", ...unit);
      const words = this.answers.summary(stage);
      this.askPerson("summary confirmation", stage, "Does this all look correct before I generate the artifact?",
        ["Looks correct", "Request changes"], words);
      this.host.write(questions, questionsText(stage, answer, "Looks correct"));
      this.must("log", "answer", "--stage", stage, "--checkpoint", "summary-confirmation",
        "--questions-file", questions, "--details", "Looks correct", ...unit);
    }
  }

  review(d: Directive): void {
    const stage = String(d.stage);
    const unit = typeof d.unit === "string" ? d.unit : null;
    // A stage done again is reviewed at the next pass. After a jump or a
    // reopen the engine starts the count again, and a wrong iteration is
    // answered with the one it names, as the skill says.
    const last = this.reviews.get(`${stage} ${unit ?? ""}`);
    const iteration = last ? last.iteration + 1 : 1;
    try {
      this.reviewPass(stage, unit, String(d.reviewer), iteration);
    } catch (error) {
      const named = error instanceof ScopeRunRefused
        ? Number(/Retry with --iteration (\d+)/.exec(error.refusal)?.[1] ?? Number.NaN)
        : Number.NaN;
      if (!Number.isInteger(named) || named === iteration) throw error;
      this.reviewPass(stage, unit, String(d.reviewer), named);
    }
    this.hooks.afterReview?.(stage, unit, this);
  }

  /**
   * Another review pass after the last one, or at the pass the engine names:
   * the repair a stale receipt asks for, or a second look the person asked for
   * (`personAsked`, which the request says as the skill's row does).
   */
  reviewAgain(stage: string, unit: string | null, personAsked = false, iteration?: number): void {
    const last = this.reviews.get(`${stage} ${unit ?? ""}`);
    if (!last) this.fail(`${stage} needs a fresh review, but it was never reviewed`);
    this.reviewPass(stage, unit, last.reviewer, iteration ?? last.iteration + 1, personAsked);
  }

  private reviewPass(stage: string, unit: string | null, reviewer: string, iteration: number, personAsked = false): void {
    const forUnit = unit === null ? [] : ["--unit", unit];
    const pass = String(iteration);
    const requestArgs = ["log", "review", "--stage", stage, "--reviewer", reviewer, "--iteration", pass, ...forUnit,
      ...(personAsked ? ["--person-asked", "--message", this.latestMessageId()] : [])];
    let request = this.must(...requestArgs);
    // A units block the engine cannot read comes back as the agent's step, a
    // print: write the block, then ask again; so does what the stage's checks
    // found first. A failed command over it would have the agent tell the
    // person a step instead, so that stops the run.
    for (let round = 0; request.kind === "print" && round < 3; round++) {
      if (!this.checksStepIfNamed(request, stage, "review") && !this.repairUnitsBlockIfNamed(String(request.message ?? ""), "review")) {
        this.fail(`the ${stage} review request printed a step the stand-in has no repair for: ${String(request.message)}`);
      }
      request = this.must(...requestArgs);
    }
    const file = typeof request.reviewFile === "string" ? request.reviewFile : null;
    if (!file) this.fail("review request named no review file");
    // A per-Unit review on a host with reviewer-scope enforcement writes its
    // dispatch record before the reviewer starts and deletes it after.
    const dispatch = this.host.fullHost && unit !== null ? `${activeRecord(this.host.proj).dir.slice(this.host.proj.length + 1)}/.aidlc-engine/reviewer-dispatch.json` : null;
    if (dispatch) this.host.write(dispatch, `${JSON.stringify({ reviewer, stage, unit, exempt: [] })}\n`);
    this.host.task(reviewer, `Review ${stage}`, () => this.host.write(file, reviewText(reviewer, iteration)));
    if (dispatch && this.host.removesDispatch) this.host.remove(dispatch);
    this.must("log", "review", "--stage", stage, "--reviewer", reviewer, "--iteration", pass, "--verdict", "READY", ...forUnit);
    this.reviews.set(`${stage} ${unit ?? ""}`, { reviewer, iteration });
  }

  /** Each correction the learnings step asked about, by stage: it is asked once. */
  private readonly learned = new Set<string>();

  /** The learnings step (stage-protocol-learnings.md): a question only about a correction the person made. */
  learnings(d: Directive): void {
    const stage = String(d.stage);
    const correction = this.answers.correction?.(stage);
    if (correction === undefined || this.learned.has(`${stage} ${correction}`)) return;
    this.learned.add(`${stage} ${correction}`);
    const unit = typeof d.unit === "string" ? ["--unit", d.unit] : [];
    const surfaced = this.must("learnings", "surface", "--slug", stage, "--correction", correction);
    const asked = (surfaced.questions as Array<{ question: string; options: string[] }> | undefined)?.[0];
    if (asked === undefined) this.fail(`learnings surface printed no question for the correction "${correction}"`, d);
    this.must("log", "decision", "--stage", stage, "--decision", asked.question,
      "--options", `|${asked.options.join("|")}`, "--question-kind", "learnings-note", ...unit);
    const choice = this.askPerson("learnings", stage, asked.question, asked.options, this.answers.learnings(stage));
    this.must("log", "answer", "--stage", stage, "--details", choice, ...unit);
    if (!choice.startsWith("Yes")) return;
    const file = String(surfaced.selections_file);
    this.host.write(file, `${JSON.stringify({
      stage_slug: stage, space: surfaced.space, intent: surfaced.intent,
      selections: [{
        candidate_id: "c1", type: "learning", scope: choice === "Yes, for the team" ? "team" : "project",
        heading: "Corrections", text: correction, source: "user_addition",
      }],
    })}\n`);
    this.must("learnings", "persist", "--slug", stage, "--selections-json", file);
  }

  gate(d: Directive): void {
    const stage = String(d.stage);
    if (d.gate !== true) {
      this.report(stage, "--result", "completed");
      return;
    }
    if (d.gate_only !== true) {
      // A stage being revised ([R]) shows its gate again as revised.
      const revising = new RegExp(`^- \\[R\\] ${stage} `, "m").test(readFileSync(activeRecord(this.host.proj).state, "utf-8"));
      const opened = this.report(stage, "--result", revising ? "revised" : "awaiting-approval");
      // The gate does not open over a units block the engine cannot read: the
      // agent repairs it and runs the same report again, following the step the
      // stage's checks may hand it first, so the gate opens before the person is
      // asked.
      if (opened.kind === "print" && this.repairUnitsBlockIfNamed(String(opened.message ?? ""), "gate")) {
        this.report(stage, "--result", revising ? "revised" : "awaiting-approval");
      }
    }
    this.hooks.atGate?.(stage, typeof d.unit === "string" ? d.unit : null, this);
    if (this.answers.stopAt?.(stage) && !this.stopped.has(stage)) {
      this.stopped.add(stage);
      this.stopForTheDay();
      return;
    }
    const words = this.answers.approve(stage, typeof d.unit === "string" ? d.unit : null);
    const choice = this.askPerson("approval", stage, `${stage} is ready for your review. How would you like to proceed?`,
      ["Approve", "Request Changes"], words);
    if (choice !== "Approve") this.fail(`the person chose ${choice} at ${stage}; the scope run only approves`, d);
    if (stage === "practices-discovery") this.promotePractices(d);
    this.report(stage, "--result", "approved", "--user-input", choice);
    this.pending = this.afterApproval?.(stage, this);
  }

  /**
   * A team-owned Unit gate (`unit_gate`), as stage-protocol-construction.md
   * says: the body and its review are settled, so learnings when listed, then
   * the approval, each report naming the Unit.
   */
  unitGate(d: Directive): void {
    const stage = String(d.stage);
    const unit = String(d.unit);
    if ((d.protocol_modules as string[] | undefined)?.includes("learnings")) this.learnings(d);
    this.report(stage, "--result", "awaiting-approval", "--unit", unit);
    const choice = this.askPerson("approval", stage, `${stage} for ${unit} is ready for your review. How would you like to proceed?`,
      ["Approve", "Request Changes"], this.answers.approve(stage, unit));
    if (choice !== "Approve") this.fail(`the person chose ${choice} at ${stage} for ${unit}; the scope run only approves`, d);
    this.report(stage, "--result", "approved", "--user-input", choice, "--unit", unit);
  }

  /**
   * The person stops for the day: the agent parks, `meanwhile` runs while no
   * one is in the work, and a new chat picks it up with `/aidlc --resume`.
   */
  stopForTheDay(meanwhile?: () => void): void {
    this.person.say("let's stop here for today");
    // The park the agent's skill names when the person asks to stop: a release
    // from before `--person-asked` names plain `park`.
    const skill = readFileSync(join(this.host.proj, this.host.skill), "utf-8");
    const parked = this.must("orchestrate", "park", ...(skill.includes("park --person-asked") ? ["--person-asked"] : []));
    this.parks.push(parked as Directive);
    meanwhile?.();
    if (this.pauseAtStop) {
      this.paused = true;
      return;
    }
    this.host.newSession();
    this.pending = this.personTypes("/aidlc --resume");
  }

  /** The person's next chat after a paused stop for the day: `/aidlc --resume`, and the drive carries on. */
  resume(): Directive {
    if (!this.paused) this.fail("there is no stop for the day to resume from");
    this.paused = false;
    this.host.newSession();
    return this.drive(this.personTypes("/aidlc --resume"));
  }

  // --- code generation ----------------------------------------------------

  writeCodePlan(d: Directive): void {
    const produces = (d.produces as string[] | undefined) ?? [];
    const planPath = produces.find((p) => p.endsWith("code-generation-plan.md"));
    const tests = produces.find((p) => p.endsWith("unit-test-instructions.md"));
    if (!planPath || !tests) this.fail("code-generation names no plan or test instructions", d);
    const contract = this.tool("aidlc-testing-posture.ts render", "testing-posture render", "");
    if (contract.status !== 0) this.fail(`testing posture render failed: ${clip(contract.stderr)}`, d);
    // A revision puts the requested change in the plan as its own step
    // (Code Generation Step 3), so the plan asked about is the revised one.
    const plan = d.plan_approval as { status?: string; feedback?: string } | undefined;
    const change = plan?.status === "revise" ? plan.feedback ?? "Apply the requested change" : null;
    this.host.write(planPath, codePlanText(contract.stdout, change));
    const name = typeof d.unit === "string" ? d.unit : "scope-run";
    this.plans.set(name, planPath);
    this.host.write(tests, `# Unit Test Instructions\n\n- Run: \`bun test test/${name}.test.ts\`\n`);
  }

  /** The brief a subagent gets: Code Generation's developer gets the testing-posture brief, verbatim. */
  handoffPrompt(d: Directive): string {
    if (d.stage !== "code-generation") return `Run ${String(d.stage)}`;
    const unit = typeof d.unit === "string" ? d.unit : null;
    const brief = this.tool("aidlc-testing-posture.ts brief", "testing-posture brief", unit ? `--unit ${unit}` : "--stage-level");
    if (brief.status !== 0) this.fail(`testing posture brief failed: ${clip(brief.stdout + brief.stderr)}`, d);
    return brief.stdout;
  }

  writeCode(d: Directive): void {
    const produces = (d.produces as string[] | undefined) ?? [];
    const unit = typeof d.unit === "string" ? d.unit : null;
    const name = unit ?? "scope-run";
    const repos = (unit ? this.hooks.codeRepo?.(unit) : undefined) ?? [];
    const source = `src/${name}.ts`;
    const test = `test/${name}.test.ts`;
    for (const at of repos.length > 0 ? repos.map((entry) => `${entry.folder ?? entry.repo}/`) : [""]) {
      this.host.write(`${at}${source}`, `export const ${camel(name)} = (): number => 42;\n`);
      this.host.write(
        `${at}${test}`,
        `import { expect, test } from "bun:test";\nimport { ${camel(name)} } from "../${source}";\n\ntest("${name}", () => expect(${camel(name)}()).toBe(42));\n`,
      );
    }
    const summary = produces.find((p) => p.endsWith("code-summary.md"));
    const trace = produces.find((p) => p.endsWith("traceability.json"));
    if (summary) this.host.write(summary, `# Code Summary\n\n## Files\n\n- ${source} (created)\n- ${test} (created)\n`);
    if (trace) {
      this.host.write(trace, `${JSON.stringify({
        stage: "code-generation",
        upstream_ids: ["FR1"],
        coverage: [{ id: "FR1", status: "OK", target: source }],
      }, null, 2)}\n`);
    }
    if (unit) {
      const extra = this.hooks.onCode?.(unit, this) ?? [];
      const { intent, space } = activeRecord(this.host.proj);
      const paths = [source, test, ...extra];
      const writes = repos.length > 0
        ? repos.flatMap(({ repo, folder }) =>
          paths.map((path) => ({ repo, path: this.hooks.manifestFromWorkspace ? `${folder ?? repo}/${path}` : path })))
        : paths.map((path) => ({ path }));
      this.host.write(
        `aidlc/spaces/${space}/intents/${intent}/construction/${unit}/code-generation/source-manifest.json`,
        `${JSON.stringify({ stage: "code-generation", unit, version: 1, writes }, null, 2)}\n`,
      );
    }
  }

  // --- asks ---------------------------------------------------------------

  ask(d: Directive): void {
    const type = String(d.ask_type ?? "");
    if (type === "plan-approval") {
      const unit = typeof d.unit === "string" ? d.unit : null;
      const question = String(d.question ?? d.prompt ?? "Approve the code plan?");
      const offered = ((d.options as { label?: string }[] | undefined) ?? []).map((o) => String(o.label ?? o));
      this.hooks.beforePlanAnswer?.(unit, this);
      const choice = this.askPerson("plan approval", "code-generation", question,
        offered.length ? offered : ["Approve Plan", "Request Changes"], this.answers.plan(unit));
      // The agent records the choice it read; a pick in a question box is on
      // record already, and recording the same choice again changes nothing.
      this.must("log", "answer", "--stage", "code-generation", "--checkpoint", "plan-approval", "--details", choice);
      return;
    }
    if (type === "construction-staffing") {
      const choices = (d.choices as { label: string; command?: string }[] | undefined) ?? [];
      const choice = this.askPerson("staffing", "", String(d.question ?? ""), choices.map((c) => c.label),
        this.answers.staffing());
      const command = choices.find((c) => c.label === choice)?.command;
      if (!command) this.fail(`the staffing question offered no command for ${choice}`, d);
      const res = this.host.bash(command);
      if (res.status !== 0) this.fail(`${command} was refused: ${clip(res.stdout + res.stderr, 1200)}`, d);
      return;
    }
    if (type === "intent-pick") {
      // A clone has no cursor of its own, so it asks which work to carry on with.
      const picks = (d.select_commands as { selector: string; command: string }[] | undefined) ?? [];
      const choice = this.askPerson("work to carry on", "", String(d.question ?? ""), picks.map((p) => p.selector),
        picks[0]?.selector ?? "");
      const command = picks.find((p) => p.selector === choice)?.command;
      if (!command) this.fail(`the work question offered no command for ${choice}`, d);
      this.pickedWork = true;
      this.pending = this.follow(this.host.bash(command));
      return;
    }
    if (type === "new-work-routing" && this.answers.newWork) {
      const description = String(d.new_work_description ?? "");
      const words = this.answers.newWork(description);
      const choice = this.askPerson("new work", String(d.stage ?? ""), String(d.question ?? ""),
        ["Part of the active work", "Separate new piece of work", "Reshape the active work"], words);
      if (choice !== "Separate new piece of work") this.fail(`the scope run only starts new work here, read ${choice}`, d);
      const scopes = (d.scope_commands as { scope: string; command: string }[] | undefined) ?? [];
      const named = scopes.find((c) => new RegExp(`\\b${c.scope}\\b`, "i").test(words));
      const command = named?.command ?? String(d.new_intent_command ?? "");
      const res = this.host.bash(command);
      let out = parseJson(res.stdout) as Directive | null;
      if (!out) this.fail(`${command} printed no directive: ${clip(res.stdout + res.stderr)}`, d);
      // A question that named no plan leaves it to the person: its separate-work
      // answer reaches the plan step, the agent proposes the plan their words
      // name, and they go ahead with it on the plan question.
      const plans = /Plans: (.*)$/s.exec(String(out.kind === "print" ? out.message ?? "" : ""))?.[1]
        .split(" / ").map((entry) => entry.split(" ")[0].replace(/:$/, "")) ?? [];
      const plan = plans.find((name) => new RegExp(`\\b${name}\\b`, "i").test(words));
      const propose = plan === undefined ? null : proposalFollowUp(out, plan);
      if (propose !== null) {
        const offer = this.next(...propose);
        if (offer.ask_type !== "scope-confirm") this.fail(`the plan step for ${plan} asked no plan question`, offer);
        this.askPerson("plan", "", String(offer.question ?? ""), ["Go ahead", "A different plan", "Tailor one"], "Go ahead");
        out = this.follow(this.host.bash(String(offer.confirm_command)));
      }
      this.pending = this.createFromPrint(out);
      return;
    }
    this.fail(`no person answer for ask ${type}`, d);
  }
}

const camel = (name: string) => name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

function sourceStage(slug: string): SourceStage | undefined {
  return sourceStages().find((s) => s.slug === slug);
}

function parseJson(text: string): Record<string, unknown> | null {
  const t = text.trim();
  if (!t.startsWith("{")) return null;
  try {
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Artifacts whose shape a later tool reads; every other one gets the generic text. */
const SHAPED_ARTIFACTS: Record<string, string> = {
  "team-practices.md": `# Team Practices

## Way of Working

- Trunk-based development with short-lived branches.

## Walking Skeleton

- Scope-dependent: follow the scope's walking-skeleton setting.

## Testing Posture

- **Methodology**: test-after
- **Ordering**: implement each testable layer, then write and run its tests.

## Deployment

- Deploy from main after the build passes.

## Code Style

- Follow the project's formatter.
`,
  "discovered-rules.md": "# Discovered Rules\n\n## Mandated\n\n- ALWAYS keep the test suite green.\n\n## Forbidden\n\n- NEVER commit secrets.\n",
  "practices-discovery-timestamp.md": "Discovered: 2026-01-01T00:00:00Z at commit 0000000\n",
};

/** Units Generation's three Unit files, written from the stand-in's Unit list. */
function unitArtifactText(path: string, units: string[]): string | null {
  const name = path.split("/").pop() ?? path;
  const rows = units.map((u, i) => ({ id: `U${i + 1}`, dir: `u${i + 1}-${u}`, name: u }));
  if (name === "unit-of-work.md") {
    return "# Units of Work\n\n## Units\n\n| Unit ID | Directory | Name | Kind | Responsibility |\n|---|---|---|---|---|\n" +
      rows.map((r) => `| ${r.id} | ${r.dir} | ${r.name} | library | ${r.name} code |`).join("\n") + "\n";
  }
  if (name === "unit-of-work-dependency.md") {
    return "# Unit Dependencies\n\n## Dependency DAG\n\n" +
      rows.map((r, i) => `- ${r.name}${i > 0 ? ` depends on ${rows[i - 1].name}` : " depends on nothing"}`).join("\n") +
      "\n\n```yaml\nunits:\n" +
      rows.map((r, i) => `  - name: ${r.name}\n    kind: library\n    depends_on: [${i > 0 ? rows[i - 1].name : ""}]`).join("\n") +
      "\n```\n";
  }
  if (name === "unit-of-work-story-map.md") {
    return "# Story Map\n\n## Map\n\n| Item | Unit ID | Directory |\n|---|---|---|\n" +
      rows.map((r, i) => `| FR${i + 1} | ${r.id} | ${r.dir} |`).join("\n") + "\n";
  }
  return null;
}

function artifactText(path: string, stage: string): string {
  const name = path.split("/").pop() ?? path;
  if (SHAPED_ARTIFACTS[name]) return SHAPED_ARTIFACTS[name];
  if (name.endsWith(".json")) return "{}\n";
  // Refined Mockups' preview, as the stage says to write it: the policy tag first in its head.
  if (name.endsWith(".html")) {
    return `<!doctype html><html><head>${PREVIEW_POLICY_TAG}<title>${stage}</title></head><body>Written by the scope run.</body></html>\n`;
  }
  return `# ${name.replace(/\.md$/, "")}\n\n## Overview\n\nWritten by the scope run for ${stage}.\n\n## Details\n\n- Covers FR1.\n`;
}

function questionsText(stage: string, answer: string, summary?: string): string {
  let text = `# ${stage} questions\n\n## Question 1\n\nWhich option fits?\n\nA. The first option\nB. The second option\nX. Other (please specify)\n\n[Answer]: ${answer}\n`;
  if (summary !== undefined) {
    text += `\n## Consolidated Summary Confirmation\n\nDoes this all look correct before I generate the artifact?\n\n- Looks correct\n- Request changes\n\n[Answer]: ${summary}\n`;
  }
  return text;
}

const DEVELOPER_SCAN = `# Developer Scan

## Developer Code Scan Results

### Scan Coverage
- **Analyzed deeply**: ./
- **Skimmed only**: none
- **Left out**: none

### Packages Found
- app - TypeScript - the project's source

## Handoff Summary

- The project's source lives under src/.
`;

function codekbText(name: string, intent: string, fingerprint: string): string {
  const title = name.replace(/\.md$/, "");
  if (name === "reverse-engineering-timestamp.md") {
    return `# Reverse Engineering Timestamp\n\n## Run Record\n\n- Date: 2026-01-01\n\n## Scope of Analysis\n\n` +
      "```yaml\n" +
      `scope_version: 1\nkind: full\nintent: ${intent}\nfingerprint: ${fingerprint}\nanalyzed:\n  paths:\n    - ./\n  components:\n    - app\nshallow:\n  paths: []\n` +
      "```\n";
  }
  let text = `# ${title}\n\n## Overview\n\nThe project's source lives under src/.\n\n## Details\n\n- One application component.\n`;
  if (name === "architecture.md") text += "\n## Interaction Diagrams\n\n```mermaid\nflowchart LR\n  user --> app\n```\n";
  if (name === "component-inventory.md") text += "\n## app\n\n- the application\n";
  return text;
}

function reviewText(reviewer: string, iteration = 1): string {
  return `## Review\n\n**Verdict:** READY\n**Reviewer:** ${reviewer}\n**Date:** 2026-01-01T00:00:00Z\n**Iteration:** ${iteration}\n\n### Findings\n\n**Prior findings**\n\n| ID | Now | Severity | Note |\n|---|---|---|---|\n\n**New findings**\n\n| Severity | Location | Finding | Required action |\n|---|---|---|---|\n\n### Summary\n\nReady.\n`;
}

function codePlanText(contract: string, change: string | null = null): string {
  const revised = change === null ? "" : `- [ ] Step 3: ${change.replace(/\s+/g, " ").trim()}\n`;
  return `# Code Generation Plan\n\n## Summary\n\n- Builds: one function and its test\n- Touches: src/scope-run.ts, test/scope-run.test.ts\n- Tests: 1 unit test\n\n## Steps\n\n- [ ] Step 1: Write src/scope-run.ts (FR1)\n- [ ] Step 2: Write and run test/scope-run.test.ts (FR1)\n${revised}\n${contract.trim()}\n`;
}

export function activeRecord(proj: string): { space: string; intent: string; dir: string; state: string } {
  const spaceFile = join(proj, "aidlc", "active-space");
  const space = existsSync(spaceFile) ? readFileSync(spaceFile, "utf-8").trim() || "default" : "default";
  const intents = join(proj, "aidlc", "spaces", space, "intents");
  const intent = readFileSync(join(intents, "active-intent"), "utf-8").trim();
  const dir = join(intents, intent);
  return { space, intent, dir, state: join(dir, "aidlc-state.md") };
}

export function auditEvents(proj: string): AuditShardEvent[] {
  const { space, intent } = activeRecord(proj);
  return lib().readAuditShardEvents(proj, intent, space);
}

export { RECORD_PREFIX };

// ---------------------------------------------------------------------------
// One scope run, and what it must show
// ---------------------------------------------------------------------------

export interface ScopeRunOptions extends StandInOptions {
  /** The project the person brings; defaults to code for existing_code scopes. */
  shape?: "code" | "empty";
  /** Flags typed with the request, after `--scope <scope>`. */
  flags?: string[];
  request?: string;
  /** A scope that does not ship (composed, or from a plugin): its file, and how it gets into the project. */
  scopeFile?: string;
  /** Run the host as Claude Code does in full (see ScopeHost.fullHost). */
  fullHost?: boolean;
  prepare?: (proj: string) => void;
  /** The project and the host that drives it; the Claude tree by default (createScopeProject). */
  project?: (shape: "code" | "empty") => { proj: string; host: ScopeHost };
}

export interface ScopeRun {
  scope: string;
  declared: DeclaredScope;
  shape: "code" | "empty";
  proj: string;
  host: ScopeHost;
  person: PersonScript;
  agent: AgentStandIn;
  final: Directive;
  ms: number;
}

/** Drive one shipped scope from the person's first request to done. */
export function runScope(scope: string, options: ScopeRunOptions = {}): ScopeRun {
  const declared = declaredScope(scope, options.scopeFile);
  const shape = options.shape ?? (declared.existingCode ? "code" : "empty");
  const { proj, host } = (options.project ?? createScopeProject)(shape);
  if (options.fullHost !== undefined) host.fullHost = options.fullHost;
  options.prepare?.(proj);
  const person = new PersonScript(host);
  const agent = new AgentStandIn(host, person, options);
  const started = Date.now();
  try {
    const first = agent.begin(options.request ?? `build the ${scope} work`, ["--scope", scope, ...(options.flags ?? [])]);
    const final = agent.drive(first);
    return { scope, declared, shape, proj, host, person, agent, final, ms: Date.now() - started };
  } catch (error) {
    if (error instanceof ScopeRunStuck) {
      error.run = { scope, declared, shape, proj, host, person, agent, final: agent.directives.at(-1) ?? {}, ms: Date.now() - started };
    }
    throw error;
  }
}

/**
 * Hand-offs the shared Stop hook is known to block today. Each one has a
 * test.todo named after it; the fix that lets the turn end removes it here.
 */
export const KNOWN_STOP_BLOCKS: readonly string[] = [];

const STATE_LINE = /^- \[(.)\] ([a-z0-9-]+) \u2014 (EXECUTE|SKIP)/;

function stateField(text: string, name: string): string | null {
  const m = new RegExp(`^- \\*\\*${name}\\*\\*: ?(.*)$`, "m").exec(text);
  return m ? m[1].trim() : null;
}

const onOff = (on: boolean) => (on ? "on" : "off");

/**
 * Everything the run must show, read from state, audit records, directives and
 * files. Returns the problems; an empty list is a pass.
 */
export interface ProblemOptions {
  /** The stages that should have run, when a person move changed the plan. */
  stages?: string[];
  /** Stages that ran before a person move took them out of the plan. */
  ranBefore?: string[];
  /** Switch checks a person move changed on purpose; the caller checks those itself. */
  skip?: Array<"learnings" | "switches">;
}

export function scopeRunProblems(run: ScopeRun, options: ProblemOptions = {}): string[] {
  const problems: string[] = [];
  const skip = new Set(options.skip ?? []);
  const { agent, person, proj } = run;
  const record = activeRecord(proj);
  const state = readFileSync(record.state, "utf-8");
  const events = auditEvents(proj);
  const count = (event: string) => events.filter((e) => e.event === event).length;
  const runStages = agent.directives.filter((d) => d.kind === "run-stage");

  // 1. The stages that ran, and the ones skipped, are the scope's.
  const expected = options.stages ?? expectedStages(run.scope, run.shape === "code");
  const lines = state.split(/\r?\n/).map((l) => STATE_LINE.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  const ticked = lines.filter((m) => m[1] === "x" && m[3] === "EXECUTE").map((m) => m[2]);
  const skipped = lines.filter((m) => m[3] === "SKIP").map((m) => m[2]);
  if (JSON.stringify(ticked) !== JSON.stringify(expected)) {
    problems.push(`stages done ${JSON.stringify(ticked)}, the scope runs ${JSON.stringify(expected)}`);
  }
  const all = sourceStages().map((s) => s.slug);
  const notRun = all.filter((s) => !expected.includes(s));
  if (JSON.stringify(skipped) !== JSON.stringify(notRun)) {
    problems.push(`stages skipped ${JSON.stringify(skipped)}, the scope skips ${JSON.stringify(notRun)}`);
  }
  const startedEvents = new Set(events.filter((e) => e.event === "STAGE_STARTED").map((e) => field(e.block, "Stage")));
  for (const s of notRun) {
    if (startedEvents.has(s) && !(options.ranBefore ?? []).includes(s)) problems.push(`${s} was started but the scope skips it`);
  }

  // 2. Every decision recorded as the person's came from the person.
  for (const line of person.ledger.unbacked()) problems.push(line);
  // A gate's Person Reply is every reply the decision stands on, in order, one
  // per line (the audit escapes the line breaks): each line from a message the
  // person sent.
  const fromTheirMessages = (reply: string): boolean => {
    const parts = reply.split("\\n");
    let at = 0;
    for (const message of person.said) {
      const lines = message.split(/\r?\n/);
      if (lines.every((line, k) => parts[at + k] === line)) at += lines.length;
      if (at === parts.length) return true;
    }
    return false;
  };
  for (const e of events.filter((e) => e.event === "GATE_APPROVED")) {
    const reply = field(e.block, "Person Reply");
    if (reply !== null && !fromTheirMessages(reply)) {
      problems.push(`GATE_APPROVED ${field(e.block, "Stage")} records ${JSON.stringify(reply)}, which the person never sent`);
    }
  }
  for (const h of agent.handoffs) {
    if (h.blocked && !KNOWN_STOP_BLOCKS.includes(h.what)) {
      problems.push(`the turn could not end at the ${h.what} question for ${h.stage}: ${clip(h.reason, 300)}`);
    }
  }
  for (const r of run.host.refusals) problems.push(`a guard refused a step the engine directed: ${r}`);

  // 3. The scope's switches, as declared.
  if (!skip.has("switches")) problems.push(...switchProblems(run, expected, skip.has("learnings"), runStages, state, count));

  // 4. A clean done, with the files on disk.
  if (run.final.kind !== "done" || run.final.workflow_continues === true) problems.push(`the run ended on ${JSON.stringify(run.final).slice(0, 200)}`);
  if (count("WORKFLOW_COMPLETED") !== 1) problems.push(`WORKFLOW_COMPLETED recorded ${count("WORKFLOW_COMPLETED")} times`);
  if (stateField(state, "Status") !== "Completed") problems.push(`state Status is ${JSON.stringify(stateField(state, "Status"))}`);
  for (const d of agent.worked) {
    for (const p of (d.produces as string[] | undefined) ?? []) {
      if (!existsSync(join(proj, p))) problems.push(`${String(d.stage)} output ${p} is not on disk`);
    }
  }
  if (expected.includes("code-generation")) {
    for (const unit of expected.includes("units-generation") ? agent.units : ["scope-run"]) {
      if (!existsSync(join(proj, "src", `${unit}.ts`))) problems.push(`the code for ${unit} is not at the project root`);
    }
  }
  return problems;
}

/** A whole scope run takes minutes, and several times longer on Windows. */
export const SCOPE_RUN_TIMEOUT_MS = 60 * 60_000;

/** A scratch directory the file's cleanup removes with its projects. */
export function scopeScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  projects.push(dir);
  return dir;
}

export function cleanupScopeProjects(): void {
  while (projects.length > 0) cleanupTestProject(projects.pop());
}

/** The test a scope-run file declares: one run, every check. */
export function scopeRunSuite(scope: string, options: ScopeRunOptions = {}): void {
  describe(`the ${scope} scope, from the person's first request to done`, () => {
    afterAll(cleanupScopeProjects);
    test("runs its stages, asks the person at every gate, keeps its switches, and ends done", () => {
      const run = runScope(scope, options);
      const problems = scopeRunProblems(run);
      console.log(`scope run ${scope}: ${run.ms} ms, ${run.host.calls.length} calls, ${run.person.said.length} person turns`);
      expect(problems).toEqual([]);
    }, SCOPE_RUN_TIMEOUT_MS);
  });
}

/** The shipped scopes that have their own t-scope-run-<scope> file. */
export function scopesWithOwnFile(): string[] {
  const dir = join(REPO_ROOT, "tests", "integration");
  return readdirSync(dir)
    .map((f) => /^t-scope-run-(.+)\.test\.ts$/.exec(f)?.[1])
    .filter((s): s is string => s !== undefined && shippedScopes().includes(s));
}

function switchProblems(
  run: ScopeRun,
  expected: string[],
  skipLearnings: boolean,
  runStages: Directive[],
  state: string,
  count: (event: string) => number,
): string[] {
  const problems: string[] = [];
  const { declared, agent } = run;
  const want: Record<string, string> = {
    Depth: declared.depth,
    "Test Strategy": declared.testStrategy,
    "Guard Policy": `${declared.guardPolicy} (from scope ${run.scope})`,
    Sensors: `${onOff(declared.sensors)} (from scope ${run.scope})`,
    ...(skipLearnings ? {} : { Learnings: `${onOff(declared.learnings)} (from scope ${run.scope})` }),
    "Summary Confirmation": `${onOff(declared.summaryConfirmation)} (from scope ${run.scope})`,
    "Plan Approval": `${onOff(declared.planApproval)} (from scope ${run.scope})`,
    Collaborators: `${onOff(declared.collaborators)} (from scope ${run.scope})`,
  };
  for (const [name, value] of Object.entries(want)) {
    const got = stateField(state, name);
    if (got !== value) problems.push(`state ${name} is ${JSON.stringify(got)}, the scope declares ${JSON.stringify(value)}`);
  }
  const ceremony: Record<string, string> = {
    sensors: onOff(declared.sensors),
    learnings: onOff(declared.learnings),
    summary_confirmation: onOff(declared.summaryConfirmation),
    plan_approval: onOff(declared.planApproval),
    collaborators: onOff(declared.collaborators),
  };
  if (skipLearnings) delete ceremony.learnings;
  for (const d of runStages) {
    const got = { ...(d.ceremony as Record<string, string> | undefined) };
    if (skipLearnings) delete got.learnings;
    const stage = lib().findStageBySlug(String(d.stage));
    if (!stage) throw new Error(`Missing stage declaration for ${String(d.stage)}`);
    const effective = { ...ceremony, summary_confirmation: onOff(lib().summaryConfirmationOwed(stage, {
      scope: run.scope, stateContent: state, ignoreGuardSwitch: true,
    })) };
    if (d.ceremony && JSON.stringify(got) !== JSON.stringify(effective)) {
      problems.push(`${String(d.stage)} carried ceremony ${JSON.stringify(got)}, the stage owes ${JSON.stringify(effective)}`);
    }
  }
  const has = (pred: (d: Directive) => boolean) => runStages.some(pred);
  const sensorRows = count("SENSOR_FIRED");
  if (declared.sensors && sensorRows === 0) problems.push("sensors are on but no sensor fired");
  if (!declared.sensors && sensorRows > 0) problems.push(`sensors are off but ${sensorRows} fired`);
  const learnings = has((d) => ((d.protocol_modules as string[] | undefined) ?? []).includes("learnings"));
  if (!skipLearnings && declared.learnings !== learnings) problems.push(`learnings ${onOff(declared.learnings)}, but stages ${learnings ? "asked" : "never asked"} for them`);
  const summaryStages = expected.filter((s) => sourceStage(s)?.summaryConfirmation);
  const summaries = count("SUMMARY_CONFIRMATION_RECORDED");
  if (declared.summaryConfirmation && summaryStages.length > 0 && summaries === 0) problems.push("summary confirmation is on but none was recorded");
  if (!declared.summaryConfirmation && summaries > 0) problems.push(`summary confirmation is off but ${summaries} were recorded`);
  if (expected.includes("code-generation")) {
    const asked = count("PLAN_APPROVAL_RECORDED");
    const skippedPlan = count("PLAN_APPROVAL_SKIPPED");
    if (declared.planApproval && (asked === 0 || skippedPlan > 0)) problems.push(`plan approval is on: ${asked} recorded, ${skippedPlan} skipped`);
    if (!declared.planApproval && (asked > 0 || skippedPlan === 0)) problems.push(`plan approval is off: ${asked} recorded, ${skippedPlan} skipped`);
  }
  const supported = has((d) => ((d.support_agents as string[] | undefined) ?? []).length > 0);
  if (declared.collaborators !== supported) problems.push(`collaborators ${onOff(declared.collaborators)}, but support agents ${supported ? "were" : "were never"} brought in`);
  if (expected.includes("units-generation") && expected.includes("code-generation")) {
    const skeleton = agent.directives.some((d) => (d.construction_checkpoint as { kind?: string } | undefined)?.kind === "skeleton");
    if (declared.skeleton !== skeleton) problems.push(`skeleton ${onOff(declared.skeleton)}, but a skeleton checkpoint ${skeleton ? "was" : "was never"} asked`);
  }
  for (const d of runStages.filter((d) => typeof d.reviewer === "string")) {
    if (declared.reviewCap === "none") problems.push(`review_cap none, but ${String(d.stage)} named a reviewer`);
    if (declared.reviewCap === "advisory" && d.reviewer_max_iterations !== 1) {
      problems.push(`review_cap advisory, but ${String(d.stage)} allows ${String(d.reviewer_max_iterations)} review passes`);
    }
  }
  return problems;
}
