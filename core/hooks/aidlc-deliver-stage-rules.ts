#!/usr/bin/env bun
// PreToolUse hook: make required active-stage rules deterministic across the
// conductor-to-subagent boundary.
//
// Codex and Copilot consume the emitted updatedInput directly. OpenCode's
// adapter consumes the same output and mutates output.args. On opencode the
// rules are left out of a helper's start where opencode's own `instructions`
// list already loads every rule file of the stage (includeHoldsRules, the
// proof the main chat's `rules_held` rests on). Kiro CLI has no
// input-rewrite channel, so its adapter observes the proposed rewrite and
// relies on native agent resource preload. Kiro IDE does not register this
// hook because tool-argument delivery is not uniform across supported
// generations; it instead preloads active memory through always-included
// workspace steering that carries the memory text (aidlc-includes.ts).
//
// Claude Code gets no rewrite: in auto mode its review covers the Agent call
// the model wrote and it refuses a call a hook changed after that review. The
// same bundle goes to the agent as it starts instead (SubagentStart). A Claude
// agent also holds the project rules (.claude/rules/aidlc.md and the memory
// copy it imports) as its chat last loaded them, and Claude Code saves a start
// context over 10,000 characters to a file the agent may never open. So where
// the bundle would not fit, the files the chat's load still holds are named
// instead of repeated (rulesHeldAsLoaded) and the rest goes whole.
// On Claude it also runs at PostToolUse, only to confirm a background launch
// the PreToolUse input did not announce (see isBackgroundDispatch).
//
// A Code Generation developer starting a one-target build is also handed its
// plan, which the conductor then leaves out (aidlc-testing-posture.ts, "The
// brief handed over by a tool"): on Claude Code, as it starts, the two record
// files that hold its plan and test instructions (briefPointer); on Copilot
// and opencode, the whole brief at the head of its message (handedBrief). On
// Codex, Kiro CLI, Kiro IDE and Cursor the conductor passes the brief.

import { readHookInput } from "../tools/aidlc-hook-input.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  hookStandsOutside,
  enterHookWorkflow,
  agentsDir,
  authorityFor,
  frontmatterBlock,
  getField,
  isAidlcAgentFile,
  markSubagentInflight,
  readIssuedDirectiveMarker,
  recordGuardBlockedRow,
  resolveWorkflowSelection,
  stateFilePath,
  stateFilePathForSelection,
  validSessionId,
} from "../tools/aidlc-lib.ts";
import {
  type GraphStage,
  loadGraph,
} from "../tools/aidlc-graph.ts";
import {
  type RuleContent,
  resolvedRuleBundle,
} from "../tools/aidlc-steering.ts";
import { includeHoldsRules, rulesHeldAsLoaded } from "../tools/aidlc-rules-held.ts";
import { runtimeHarnessName } from "../tools/aidlc-runtime-paths.ts";
import {
  BRIEF_NOT_HANDED,
  BRIEF_REWRITE_HARNESSES,
  briefPointer,
  handedBrief,
  handedBriefTarget,
} from "../tools/aidlc-testing-posture.ts";
import { recordSubagentDispatch } from "./aidlc-log-subagent.ts";

type HookInput = {
  agent_type?: unknown;
  cwd?: string;
  hook_event_name?: string;
  session_id?: unknown;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
};

export type DispatchRuleResult = {
  changed: boolean;
  updatedInput?: Record<string, unknown>;
  error?: string;
};

const DISPATCH_TOOLS = new Set(["task", "agent", "spawn_agent", "subagent"]);
const EXEMPT_AGENTS = new Set(["aidlc-composer-agent"]);
const DEVELOPER_AGENT = "aidlc-developer-agent";
// Keep hook stdout comfortably below the smallest observed subprocess capture
// ceiling. Oversized bundles fail before writing so callers receive complete
// repair guidance instead of a truncated, invalid JSON response.
const DISPATCH_HOOK_OUTPUT_MAX_BYTES = 512 * 1024;
const PRELOAD_FALLBACK_ENV = "AIDLC_DISPATCH_RULES_PRELOAD_FALLBACK";

function isAidlcAgent(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-z0-9][a-z0-9-]*-agent$/.test(value) &&
    existsSync(join(agentsDir(), `${value}.md`)) &&
    isAidlcAgentFile(join(agentsDir(), `${value}.md`)) &&
    !EXEMPT_AGENTS.has(value)
  );
}

function currentStage(projectDir: string): string | null {
  const path = stateFilePath(projectDir);
  if (!existsSync(path)) return null;
  try {
    return getField(readFileSync(path, "utf-8"), "Current Stage")?.trim() || null;
  } catch {
    return null;
  }
}

// The stage the work is doing. A stage run on its own (`--single`) never moves
// Current Stage, so its stage comes from the step the engine issued for it.
function stageOnRecord(projectDir: string): string | null {
  const issued = readIssuedDirectiveMarker(projectDir, null);
  return issued?.single === true ? issued.stage : currentStage(projectDir);
}

// Resolve which stage a brief belongs to, most-authoritative signal first:
// 1. An explicit stage-file path in the brief (the protocol tells dispatched
//    briefs to name it) - unambiguous.
// 2. The stage on record (stageOnRecord): the stage of a stage run on its own,
//    else the state file's Current Stage - dispatches happen DURING a stage, so
//    this is the stage whose rules apply. It outranks prose mentions: a brief that
//    happens to name one OTHER stage's slug in passing ("after
//    scope-definition completes...") must not bind that stage's bundle.
// 3. A unique slug mention in the brief - last resort when no stage is on
//    record. Ambiguous mentions bind nothing.
function promptStage(prompt: string, fallback: string | null): GraphStage | null {
  const graph = loadGraph();
  const bySlug = new Map(graph.map((node) => [node.slug, node]));
  const stagePath = prompt.match(
    /(?:^|[/\\])stages[/\\](?:initialization|ideation|inception|construction|operation)[/\\]([a-z0-9][a-z0-9-]*)\.md\b/i,
  );
  if (stagePath) {
    const explicit = bySlug.get(stagePath[1]);
    if (explicit) return explicit;
  }

  if (fallback) return bySlug.get(fallback) ?? null;

  const named = graph.filter((node) => {
    const escaped = node.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?:$|[^a-z0-9-])`, "i").test(
      prompt,
    );
  });
  if (named.length === 1) return named[0];
  return null;
}

// Names the files an agent already holds, in place of their text; like the
// framing sentence, it says what they are, never how they reached the agent.
const HELD_LINE = "These files are this stage's rules too; their text is already in your project instructions: ";

// `held`: files of `content` the agent already holds, named in one line in
// place of their text. The digest stays the whole stage bundle's.
function bundleBlock(stage: string, content: RuleContent[], held: string[] = []): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(content), "utf-8")
    .digest("hex");
  const body = content
    .filter(({ path }) => !held.includes(path))
    .map(({ path, text }) => `\n### ${path}\n${text}`)
    .join("");
  return (
    `\n\n<!-- AIDLC_DISPATCH_RULES_BEGIN sha256:${digest} stage:${stage} -->\n` +
    "## Active AI-DLC Rule Bundle\n" +
    // Framing only. The heading above is pinned (t248) and the rule text below is
    // delivered verbatim; this sentence is the part a reader sees, so it says what
    // the rules ARE rather than which component resolved them. A recipient that
    // quotes its context back into chat then quotes nothing about the machinery.
    "These are the required rules for this stage. Apply the content verbatim; later prose summaries do not replace it.\n" +
    (held.length > 0 ? `${HELD_LINE}${held.join(", ")}.\n` : "") +
    body +
    `\n<!-- AIDLC_DISPATCH_RULES_END sha256:${digest} -->`
  );
}

function hasExactBundle(
  prompt: string,
  stage: string,
  content: RuleContent[],
): boolean {
  return prompt.includes(bundleBlock(stage, content));
}

// opencode's own `instructions` list puts the memory files into every request,
// a helper's included, and opencode keeps a helper's start in the main chat's
// record of the call, so a copy there would only fill that chat. The rules go
// in wherever that include does not cover the stage's files. Kiro CLI's
// adapter only observes the rewrite, so its output stays as it is.
function includeLoadsRules(projectDir: string, sessionId: unknown, space: string, content: RuleContent[]): boolean {
  return typeof sessionId === "string" && runtimeHarnessName(projectDir) === "opencode" &&
    includeHoldsRules(projectDir, sessionId, space, [...new Set(content.map((entry) => entry.path))]);
}

function augmentText(
  prompt: string,
  projectDir: string,
  fallbackStage: string | null,
  sessionId?: unknown,
): { prompt: string; changed: boolean; error?: string } {
  const node = promptStage(prompt, fallbackStage);
  if (!node) return { prompt, changed: false };
  const space = resolveWorkflowSelection(projectDir).space;
  const bundle = resolvedRuleBundle(node, projectDir, space);
  if (bundle.error) return { prompt, changed: false, error: bundle.error };
  if (
    bundle.content.length === 0 ||
    hasExactBundle(prompt, node.slug, bundle.content) ||
    includeLoadsRules(projectDir, sessionId, space, bundle.content)
  ) {
    return { prompt, changed: false };
  }
  return {
    prompt: prompt + bundleBlock(node.slug, bundle.content),
    changed: true,
  };
}

function promptText(input: Record<string, unknown>): string {
  for (const field of ["prompt", "message", "description", "task"]) {
    if (typeof input[field] === "string") return input[field] as string;
  }
  if (Array.isArray(input.items)) {
    return input.items
      .map((item) =>
        item &&
        typeof item === "object" &&
        "text" in item &&
        typeof item.text === "string"
          ? item.text
          : ""
      )
      .join("\n");
  }
  return "";
}

// `prompt` is `prefix` + `original` + what the rules add after it.
function withPrompt(
  input: Record<string, unknown>,
  original: string,
  prompt: string,
  prefix = "",
): Record<string, unknown> {
  for (const field of ["prompt", "message", "description", "task"]) {
    if (typeof input[field] === "string") return { ...input, [field]: prompt };
  }
  if (Array.isArray(input.items)) {
    const after = prompt.slice(prefix.length + original.length);
    return {
      ...input,
      items: [
        ...(prefix ? [{ type: "text", text: prefix }] : []),
        ...input.items,
        ...(after ? [{ type: "text", text: after }] : []),
      ],
    };
  }
  return input;
}

// The developer's brief for a one-target Code Generation build, for the head
// of its start message on a harness that rewrites it; "" when this start gets
// none: not a developer, a step that builds several targets or none, a message
// naming another target, or a message that already carries it.
function startBrief(projectDir: string, agent: unknown, message: string): string {
  if (agent !== DEVELOPER_AGENT) return "";
  const target = handedBriefTarget(projectDir, message);
  if (target === null) return "";
  const handed = handedBrief(projectDir, target);
  if (handed === null) return BRIEF_NOT_HANDED;
  return message.includes(handed.brief) ? "" : handed.text;
}

// The agent a single dispatch names, as each harness's dispatch input carries it.
function dispatchAgent(input: Record<string, unknown>): unknown {
  return input.subagent_type ?? input.agent_type ?? input.agent ?? input.role;
}

// Every helper one dispatch call sends, read as the rules read them: one name,
// or a crew's roles; empty strings for names the call does not carry.
function dispatchedAgents(toolName: string, input: Record<string, unknown>): string[] {
  const named = (value: unknown): string => (typeof value === "string" ? value : "");
  if (toolName.toLowerCase() === "subagent" && Array.isArray(input.stages) && input.stages.length > 0) {
    return input.stages.map((stage) =>
      stage && typeof stage === "object" ? named((stage as Record<string, unknown>).role) : "");
  }
  return [named(dispatchAgent(input))];
}

// The record that this call sends its helpers (aidlc-log-subagent.ts), on the
// paths that let it go; a later guard that refuses it leaves the record open,
// which reads as a doubt and never as a reviewer that did not finish.
function recordDispatch(parsed: HookInput, projectDir: string): void {
  try {
    const toolName = parsed.tool_name ?? "";
    if (!DISPATCH_TOOLS.has(toolName.toLowerCase())) return;
    recordSubagentDispatch(projectDir, parsed.session_id, dispatchedAgents(toolName, parsed.tool_input ?? {}));
  } catch {
    // Evidence only: never the dispatch's output or exit code.
  }
}

function augmentSingleDispatch(
  input: Record<string, unknown>,
  projectDir: string,
  fallbackStage: string | null,
  withBrief = true,
  sessionId?: unknown,
): DispatchRuleResult {
  const agent = dispatchAgent(input);
  if (!isAidlcAgent(agent)) return { changed: false };
  const original = promptText(input);
  if (!original) return { changed: false };
  const brief = withBrief && BRIEF_REWRITE_HARNESSES.has(runtimeHarnessName(projectDir))
    ? startBrief(projectDir, agent, original) : "";
  const prefix = brief ? `${brief}\n\n` : "";
  const augmented = augmentText(prefix + original, projectDir, fallbackStage, sessionId);
  if (augmented.error) return { changed: false, error: augmented.error };
  if (!augmented.changed && !prefix) return { changed: false };
  return {
    changed: true,
    updatedInput: withPrompt(input, original, augmented.prompt, prefix),
  };
}

export function augmentDispatchRules(
  toolName: string,
  input: Record<string, unknown>,
  projectDir: string,
  withBrief = true,
  sessionId?: unknown,
): DispatchRuleResult {
  if (!DISPATCH_TOOLS.has(toolName.toLowerCase())) return { changed: false };
  const fallbackStage = stageOnRecord(projectDir);
  if (toolName.toLowerCase() !== "subagent") {
    return augmentSingleDispatch(input, projectDir, fallbackStage, withBrief, sessionId);
  }

  const stages = Array.isArray(input.stages) ? input.stages : [];
  let changed = false;
  const updatedStages: unknown[] = [];
  for (const stage of stages) {
    if (!stage || typeof stage !== "object") {
      updatedStages.push(stage);
      continue;
    }
    const entry = stage as Record<string, unknown>;
    if (!isAidlcAgent(entry.role) || typeof entry.prompt_template !== "string") {
      updatedStages.push(stage);
      continue;
    }
    const augmented = augmentText(
      entry.prompt_template,
      projectDir,
      fallbackStage,
    );
    if (augmented.error) return { changed: false, error: augmented.error };
    changed ||= augmented.changed;
    updatedStages.push(
      augmented.changed
        ? { ...entry, prompt_template: augmented.prompt }
        : entry,
    );
  }
  return changed
    ? { changed: true, updatedInput: { ...input, stages: updatedStages } }
    : { changed: false };
}

export function dispatchHookOutput(
  parsed: HookInput,
  projectDir: string,
): DispatchRuleResult {
  return augmentDispatchRules(
    parsed.tool_name ?? "",
    parsed.tool_input ?? {},
    projectDir,
    true,
    parsed.session_id,
  );
}

// Whether this call started a background worker. PreToolUse sees a requested
// `run_in_background: true`. Claude Code also launches an Agent in the
// background without that flag; only the PostToolUse response confirms it,
// with status "async_launched". Count that case there, and only there, so no
// launch is counted twice.
function isBackgroundDispatch(parsed: HookInput): boolean {
  const requested = parsed.tool_input?.run_in_background === true;
  if (parsed.hook_event_name !== "PostToolUse") return requested;
  const response = parsed.tool_response;
  return (
    !requested &&
    response !== null &&
    typeof response === "object" &&
    (response as { status?: unknown }).status === "async_launched"
  );
}

function recordAcceptedBackgroundDispatch(
  parsed: HookInput,
  projectDir: string,
): void {
  try {
    const toolName = (parsed.tool_name ?? "").toLowerCase();
    if (!DISPATCH_TOOLS.has(toolName) || !isBackgroundDispatch(parsed)) {
      return;
    }
    const rawSessionId = parsed.session_id;
    if (
      rawSessionId !== undefined &&
      rawSessionId !== "" &&
      (typeof rawSessionId !== "string" ||
        validSessionId(rawSessionId) === null)
    ) {
      return;
    }
    const sessionId =
      typeof rawSessionId === "string" && rawSessionId.length > 0
        ? rawSessionId
        : undefined;
    const selection = resolveWorkflowSelection(projectDir, { sessionId });
    if (!existsSync(stateFilePathForSelection(projectDir, selection))) return;
    // The dispatch stamp. This hook fires on the dispatch itself, in the MAIN
    // session, so the authority it reads here is the one that sent the agent:
    // the human's newer instruction, or the engine's. The agent inherits it and
    // is judged on it, instead of arriving with no authority of its own and
    // meeting a fence that nobody intended for it. Read before the mark so the
    // in-flight entry it writes cannot be mistaken for the dispatcher.
    const dispatchAuthority = authorityFor(projectDir, {
      hookInput: null,
      sessionId: rawSessionId,
    }).covered;
    markSubagentInflight(projectDir, rawSessionId, dispatchAuthority);
  } catch {
    // In-flight evidence is advisory. Its write must never alter dispatch
    // acceptance, rule-delivery output, or the hook's established exit codes.
  }
}

export async function run(input: string): Promise<number> {
  let parsed: HookInput;
  try {
    parsed = JSON.parse(input) as HookInput;
  } catch {
    return 0;
  }
  const rawProjectDir =
    process.env.AIDLC_PROJECT_DIR ??
    process.env.CLAUDE_PROJECT_DIR ??
    parsed.cwd ??
    process.cwd();
  const projectDir = isAbsolute(rawProjectDir)
    ? rawProjectDir
    : resolve(process.cwd(), rawProjectDir);
  // A dispatch in a conversation that has not joined the selected workflow gets
  // none of that workflow's stage rules and records nothing in its ledger.
  const workflow = enterHookWorkflow(projectDir, parsed.session_id);
  try {
    if (hookStandsOutside(workflow)) return 0;
    return deliver(parsed, projectDir);
  } finally {
    workflow.restore();
  }
}

function recordStageRulesBlocked(parsed: HookInput, projectDir: string, reason: string): void {
  try {
    recordGuardBlockedRow(projectDir, {
      eventType: "STAGE_RULES_BLOCKED",
      hook: "deliver-stage-rules",
      reason,
      session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
    });
  } catch {
    return;
  }
}

// Claude Code shows a hook's context whole up to 10,000 characters; over that
// it saves the text to a file, shows the agent the first 2,000 and the path,
// and does not ask the agent to read it (its hooks page). Judged on UTF-8
// bytes, never fewer than the characters it counts.
const CLAUDE_INLINE_MAX_BYTES = 10_000;

// Only a start context still over that size opens with it: there the file is
// the only copy of what the agent does not already hold. A developer's head
// (briefPointer) follows it, inside those 2,000 characters but for the tail of
// its files rule.
const START_LEAD =
  "If this text was saved to a file instead of shown here in full, read that whole file before you start: " +
  "it holds the required rules for this stage.";

function fitsInline(text: string): boolean {
  return Buffer.byteLength(text, "utf-8") <= CLAUDE_INLINE_MAX_BYTES;
}

// An agent whose definition sets `omitClaudeMd: true` starts without the
// project instructions (Claude Code's subagents page), so it holds none of the
// memory its chat loaded. Any spelling of the key that is not plainly false
// counts as set, and so does an agent file that cannot be read: such an agent
// gets the rules' text, never only their names.
function startsWithoutProjectInstructions(agent: string): boolean {
  try {
    const text = readFileSync(join(agentsDir(), `${agent}.md`), "utf-8").replace(/^\uFEFF/, "");
    const key = /^\s*omitClaudeMd\s*:(.*)$/m.exec(frontmatterBlock(text) ?? "");
    return key !== null && !/^["']?false["']?\s*(?:#.*)?$/i.test(key[1].trim());
  } catch {
    return true;
  }
}

// The bundle of the stage on record for an agent's start, after `before` (a
// developer's head): whole when that fits inline; otherwise without the files
// the agent's chat loaded and still holds, which it names. "" for no bundle.
function startBundle(projectDir: string, parsed: HookInput, agent: string, before: string): string {
  const node = promptStage("", stageOnRecord(projectDir));
  if (!node) return "";
  const space = resolveWorkflowSelection(projectDir).space;
  const bundle = resolvedRuleBundle(node, projectDir, space);
  if (bundle.error || bundle.content.length === 0) return "";
  const whole = bundleBlock(node.slug, bundle.content);
  // Judged on the text as it would be printed (a bundle alone loses its leading blank lines).
  if (fitsInline(before ? before + whole : whole.replace(/^\n+/, "")) || startsWithoutProjectInstructions(agent)) {
    return whole;
  }
  const held = rulesHeldAsLoaded(projectDir, parsed.session_id, space, bundle.content.map((entry) => entry.path));
  return bundleBlock(node.slug, bundle.content, held);
}

// Claude Code starting an agent: the bundle for the stage on record, read now,
// as its context, and a developer's brief before it. Nothing is recorded (the
// dispatch was, at PreToolUse), and nothing can be refused here: an unreadable
// rule already refused the dispatch.
function deliverAtStart(parsed: HookInput, projectDir: string): number {
  const agent = parsed.agent_type;
  if (!isAidlcAgent(agent)) return 0;
  // A one-target Code Generation developer: where its plan is (briefPointer),
  // then an interrupted build's progress, then the rules. The head is made
  // first: the plan reaches the developer even when its stage's rules cannot
  // be read here (the dispatch already passed the rules check).
  const target = agent === DEVELOPER_AGENT ? handedBriefTarget(projectDir, null) : null;
  const pointer = target === null ? null : briefPointer(projectDir, target);
  const head = target === null ? "" : pointer === null ? `${BRIEF_NOT_HANDED}\n` : pointer.head;
  const context = (withBrief: boolean): string | null => {
    const before = withBrief && head ? `${head}${pointer?.progress ?? ""}` : "";
    let rules: string;
    try {
      rules = startBundle(projectDir, parsed, agent, before);
    } catch (error) {
      if (!head) throw error;
      rules = "";
    }
    if (!before && !rules) return null;
    const text = before ? `${before}${rules}` : rules.replace(/^\n+/, "");
    if (fitsInline(text)) return text;
    return before ? `${START_LEAD}\n\n${text}` : `${START_LEAD}${rules}`;
  };
  for (const withBrief of [true, false]) {
    const text = context(withBrief);
    if (text === null) return 0;
    const output = `${JSON.stringify({
      hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: text },
    })}\n`;
    if (Buffer.byteLength(output, "utf-8") <= DISPATCH_HOOK_OUTPUT_MAX_BYTES) {
      process.stdout.write(output);
      return 0;
    }
  }
  return 0;
}

function preToolUseOutput(updatedInput: Record<string, unknown>): string {
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } })}\n`;
}

function outputBytesOf(updatedInput: Record<string, unknown>): number {
  return Buffer.byteLength(preToolUseOutput(updatedInput), "utf-8");
}

function deliver(parsed: HookInput, projectDir: string): number {
  if (parsed.hook_event_name === "SubagentStart") return deliverAtStart(parsed, projectDir);
  // The rules were delivered before the dispatch; afterwards the hook only
  // records a background launch its input did not announce.
  if (parsed.hook_event_name === "PostToolUse") {
    recordAcceptedBackgroundDispatch(parsed, projectDir);
    return 0;
  }
  let result = dispatchHookOutput(parsed, projectDir);
  // The rules' size limit is judged on the rules: a brief that would push the
  // output over it is left out, and the message goes as the conductor wrote it.
  if (result.changed && result.updatedInput && outputBytesOf(result.updatedInput) > DISPATCH_HOOK_OUTPUT_MAX_BYTES) {
    result = augmentDispatchRules(parsed.tool_name ?? "", parsed.tool_input ?? {}, projectDir, false, parsed.session_id);
  }
  if (result.error) {
    process.stderr.write(`${result.error}\n`);
    recordStageRulesBlocked(parsed, projectDir, "rules-unreadable");
    return 2;
  }
  if (!result.changed || !result.updatedInput) {
    recordAcceptedBackgroundDispatch(parsed, projectDir);
    recordDispatch(parsed, projectDir);
    return 0;
  }
  const output = preToolUseOutput(result.updatedInput);
  const outputBytes = Buffer.byteLength(output, "utf-8");
  if (outputBytes > DISPATCH_HOOK_OUTPUT_MAX_BYTES) {
    if (process.env[PRELOAD_FALLBACK_ENV] === "1") {
      process.stderr.write(
        `[aidlc] Advisory: this stage's rule files add up to ${outputBytes} bytes, which exceeds the safe ` +
          `${DISPATCH_HOOK_OUTPUT_MAX_BYTES}-byte limit for attaching them to a subagent brief. ` +
          "Nothing partial was written. This harness loads the same rule files itself, through " +
          "its own active-memory preload fallback, so the work continues without them attached.\n",
      );
      recordAcceptedBackgroundDispatch(parsed, projectDir);
      recordDispatch(parsed, projectDir);
      return 3;
    }
    process.stderr.write(
      `[aidlc] This stage's rule files add up to ${outputBytes} bytes, exceeding the safe ` +
        `${DISPATCH_HOOK_OUTPUT_MAX_BYTES}-byte output limit for handing them to a subagent. ` +
        "The subagent was not started, and nothing partial was written. Shorten or split " +
        "the rule files for the active stage, then start the subagent again.\n",
    );
    recordStageRulesBlocked(parsed, projectDir, "oversize");
    return 2;
  }
  recordAcceptedBackgroundDispatch(parsed, projectDir);
  recordDispatch(parsed, projectDir);
  // Claude Code runs the call as written; its agent gets the rules at start.
  if (runtimeHarnessName(projectDir) !== "claude") process.stdout.write(output);
  return 0;
}

if (import.meta.main) process.exit(await run(await readHookInput()));
