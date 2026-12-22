#!/usr/bin/env bun
// aidlc-copilot-adapter.ts — the GitHub Copilot hook shim (AUTHORED shell
// file; the aidlc-*.ts hook bodies beside it are PACKAGED core, byte-shared
// with the Claude Code harness). Modeled on codex's aidlc-codex-adapter.ts:
// ONE shim normalizes the harness payload to the ClaudeCodeHookInput shape
// and hands it to the named core hook, forwarding the result. The four guards
// run theirs inside this process (runGuard); the other hooks run as children.
//
// ONE dist serves BOTH Copilot surfaces (CLI 1.0.74+ and VS Code agent mode
// 1.130+): the shipped .github/hooks/aidlc.json registers PascalCase event
// names. The CLI delivers mostly Claude-shaped snake_case payloads; VS Code
// uses its documented camelCase tool names/inputs plus snake_case agent ids.
// The adapter accepts both dialects. The
// load-bearing differences from Claude Code, all live-captured
// (captured by the compatibility spike):
//   1. File-tool input keys differ: Copilot sends `path` + `file_text` /
//      `old_str` / `new_str` where the core hooks read `file_path`. The shim
//      re-keys. Tool NAMES already match (Bash/Write/Edit/Read).
//   2. PreToolUse may carry NO agent identity. SubagentStart/SubagentStop
//      bracket each delegation, so the shim keeps a locked per-project ledger
//      keyed by host session + subagent id. A call is attributed, in order: to
//      the entry whose bound child session it arrives under (a CLI subagent's
//      own session, bound at its brief); to a self-named entry whose own
//      session it is (CLI events that carry agent_id and parent_agent_id);
//      then by the older guesses, VS Code's correlated session or the CLI's
//      exactly-one-active toolu_* fallback. Zero or several candidates forward
//      no identity, so reviewer scope fails open rather than mis-attributing.
//   3. SubagentStart arrives camelCase (agentName, sessionId — live-verified
//      quirk) while every other PascalCase-registered event arrives
//      snake_case. Field reads tolerate both casings.
//   4. The guard-tool-call BLOCK channel is stdout JSON, not exit-2/stderr: the core
//      guards answer exit 2 + reason on stderr, and the shim converts that
//      into {"hookSpecificOutput": {"hookEventName": "PreToolUse",
//      "permissionDecision": "deny", "permissionDecisionReason": ...}} — the
//      one deny dialect BOTH surfaces honor (live-verified on the CLI:
//      the call is refused and the reason is relayed to the model).
//   5. CLI SessionStart/Stop consume Claude-shaped top-level fields, while VS
//      Code requires the same fields inside hookSpecificOutput. The shim emits
//      both representations so one registration remains valid on both.
//   6. VS Code does not document SessionEnd, so the shared hook manifest omits
//      it on both hosts. The next SessionStart reconciles the prior session
//      (codex D-4 pattern) through the heartbeat file.
//   7. Every subagent launch is one dispatch: VS Code's runSubagent
//      ({prompt, description, agentName}) and the CLI's task tool ({agent_type,
//      prompt, ...}, reported as Agent to PascalCase hooks). The shim forwards
//      the exact active-stage rule bundle rewrite in the host's own input shape
//      (modifiedArgs for the CLI, updatedInput for VS Code), runs the Plan
//      Approval check, and converts an unloadable-rule exit 2 into the Copilot
//      deny envelope.
//   8. VS Code fires UserPromptSubmit for each runSubagent subagent, carrying
//      the agent's briefing as `prompt` under the parent chat's session id
//      (live-captured on VS Code 1.131, #1411). The CLI fires it for each task
//      subagent under the subagent's own id (the task call's id on 1.0.74;
//      live-captured on 1.0.74, 1.0.95 and 1.0.96). The dispatch records a
//      digest of the brief, and record-human-turn drops a matching prompt, so
//      a briefing is never counted as the person's turn or words.
//   9. VS Code asks "Run command? Allow / Skip" before every shell call unless
//      a PreToolUse hook answers permissionDecision "allow" (#1411). In VS Code
//      (its `run_in_terminal` tool) the shim answers allow for AI-DLC's own
//      routine commands: the strict parse that claims and rewrites the workflow
//      commands, plus the project-scoped routes in the dispatcher's own table
//      (log, state, runtime, learnings, ...), only after every guard exited 0,
//      and only for a command every shell reads the same way (plainInEveryShell)
//      whose arguments stay inside the project. Host-only routes (hooks,
//      adapters, statusline), internal routes, machine-level commands, a
//      caller's own command (--check-cmd), and the commands keepsPrompt names
//      (they throw away or merge work, change the stages, gates, or reviews the
//      person sees, reach the remote, or run code AI-DLC does not ship) never
//      qualify. The Copilot CLI gets no decision, so the team's own
//      --allow-tool/--deny-tool rules apply, and every other shell call follows
//      the host's own approval settings.
//  10. A skill the person invokes by its slash name (`/aidlc fix the greeter`)
//      reaches UserPromptSubmit as Copilot's sentence plus the installed
//      SKILL.md body with every `$ARGUMENTS` replaced by the typed words; the
//      typed line is in no field (live-captured on the CLI, 1.0.83 and 1.0.95).
//      The shim hands the core hook the line rebuilt from that structure, and
//      only when the installed file with those words equals the prompt's body
//      byte for byte (copilotSkillInvocationLine).
//  11. The CLI hands a Stop block's reason back to the agent as a new prompt,
//      with the same keys as a typed one (live-captured on 1.0.103). The Stop
//      case keeps a digest of the reason it sent for that chat and the chat's
//      next prompt but Copilot's notice (#12) spends it: an exact match is the
//      host's turn, never the person's message or reply (armStopNote,
//      spendStopNote).
//  12. When a shell command it handed back still running ends, the CLI starts a
//      turn with its own notice, one `<system_notification>` element with the
//      same keys as a typed prompt (live-captured on 1.0.128; its session
//      record marks it only after this hook returns). The whole element is the
//      host's turn (COPILOT_HOST_TEMPLATES), and it spends no Stop note.
//
// Wiring (.github/hooks/aidlc.json, emitted by harness/copilot/emit.ts) is
// matcher-FREE by design: VS Code parses but IGNORES matchers, so a matcher
// registered for the CLI would silently broaden on the IDE. Every target
// self-filters on tool_name instead.
//
// Usage: bun {{HARNESS_DIR}}/hooks/aidlc-copilot-adapter.ts <target>
// where <target> ∈ session-start | record-human-turn | guard-tool-call |
//                  post-tool | validate-state | subagent-start |
//                  log-subagent | continue-workflow

import { readHookInput } from "../tools/aidlc-hook-input.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  beforeDelimiter,
  decideFence,
  ENGINE_OWNED_STATE_TRANSITIONS,
  workflowParticipation,
  hookStandsOutside,
  enterHookWorkflow,
  boundDirectiveMessage,
  claimCopilotCommand,
  constructionPolicyChangeAllowed,
  personCheckSwitchAllowed,
  humanActedSinceGate,
  hostTemplateOrigin,
  type CopilotCommandClaim,
  type HostTurnTemplate,
  type CopilotDirectiveMetadata,
  isReadOnlyNextArgv,
  nextLineFlags,
  readOrchestratorLauncherOptions,
  normalizeDriveLetter,
  recordCopilotHumanSequence,
  recordHookDrop,
  recordPreWorkflowHeartbeat,
  resolveWorkflowSelection,
  noteHelperSession,
  runHookHere,
  sessionsDir,
  settleCopilotCommand,
  settleCopilotIntentBoundary,
  stateFilePath,
  stateFilePathForSelection,
  validSessionId,
  writeSessionPidAncestry,
} from "../tools/aidlc-lib.ts";
import { writeChatUnlessNamed } from "../tools/aidlc-record-core.ts";
import { appendCoordinationStoodAside, appendSubagentPromptUnmatched } from "../tools/aidlc-audit.ts";
import { patchTargets } from "./review-freeze-command.ts";
import { keptRestartRun } from "../tools/aidlc-question-store.ts";
import { ROUTES, routePolicyFor, withoutProjectDirFlag } from "../tools/aidlc.ts";
import { aidlcInvocation, bunLaunchFlags, bunLaunchFor, bunLaunchOptionWords, quoteCommandArgument, withoutBunLaunchOptions } from "../tools/aidlc-runtime-paths.ts";
import { LAUNCHER_PATH, launcherBody, launcherVoucherUnspent, recordLauncherVoucher } from "../tools/aidlc-launcher-voucher.ts";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const ATTEMPT_FLAG = "--aidlc-attempt-id";
// Copilot CLI's notice that a shell command has ended (difference #12): the
// element alone, as Claude Code's task notification is framed; no word inside
// it is read, and a word of the person's before or after it leaves the message
// theirs.
const COPILOT_HOST_TEMPLATES: readonly HostTurnTemplate[] = [
  { name: "copilot system notification", pattern: /^<system_notification>\r?\n[\s\S]*\r?\n<\/system_notification>$/ },
];

// Names the command the way this tree renders every other one: `aidlc` on a
// shipped install, the bun entry on a source checkout (#1411).
interface CopilotHookInput {
  hook_event_name?: string;
  session_id?: string;
  sessionId?: string;
  cwd?: string;
  source?: string;
  reason?: string;
  tool_name?: string;
  toolName?: string;
  tool_input?: unknown;
  toolInput?: unknown;
  toolArgs?: unknown;
  tool_result?: unknown; toolResult?: unknown; tool_response?: unknown; toolResponse?: unknown;
  tool_use_id?: string; toolUseId?: string; tool_call_id?: string; toolCallId?: string;
  agent_name?: string;
  agentName?: string;
  agent_type?: string;
  agent_id?: string;
  parent_agent_id?: string;
  agentId?: string;
  agent_display_name?: string;
  stop_reason?: string;
  stop_hook_active?: boolean;
  prompt?: string;
  user_prompt?: string;
  message?: string;
}

// Copilot delivers a skill the person invoked by its slash name (`/aidlc fix the
// greeter`) as ONE prompt: its own sentence naming the skill, then a
// <skill-context> block holding the installed SKILL.md body with every
// `$ARGUMENTS` replaced by the typed words (live-captured on the CLI, 1.0.83 and
// 1.0.95). The typed line is in no field, so read as it came the prompt put
// 90,000 characters of our own skill text on the record and nothing of what the
// person asked for, and a bare `next` had no line of theirs to read. The line is
// rebuilt from the structure instead. The install's own
// `.github/skills/<name>/SKILL.md` is located inside the prompt by our own
// literal chunks (the body's text before the first `$ARGUMENTS` and after the
// last), the arguments' length follows from the two lengths, and the rebuild is
// accepted only when the body with every `$ARGUMENTS` replaced by those
// arguments equals the prompt's region byte for byte; once more with CRLF folded
// to LF on both sides, for a host that folds a team clone's line endings.
// Copilot's sentence only names which skill file to read and proves nothing.
// Anything else (no skill named, no file, no `$ARGUMENTS`, a region that is not
// our file) returns the prompt unchanged, today's path. The record's text is then
// a rebuilt "/aidlc <args>", not the person's keystrokes: the slash and the name
// are the skill they invoked, the arguments are the host's verbatim substitution.
// Nothing here reads meaning.
const ARGUMENTS_TOKEN = "$ARGUMENTS";
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Copilot desktop on Windows reports its session root as an extended-length
// path (\\?\C:\...), while the agent writes ordinary C:\... paths. Node and
// Bun keep that spelling through realpath(), so the two forms land in
// different path namespaces: relative() returns the target unchanged and
// confinedPath() drops every in-project write. The same raw root is pinned as
// AIDLC_PROJECT_DIR, where core hooks compare it with startsWith() against
// plain paths and miss there too. Fold both forms into the ordinary one at
// the trust boundary, for the root and for every target. Drive-letter case
// is normalized separately by core's normalizeDriveLetter().
function normalizeExtendedLengthPath(input: string): string {
  if (platform() !== "win32") return input;
  // Windows takes either slash in the prefix: //?/C:/x names C:\x too.
  const drive = /^[\\/]{2}\?[\\/]([A-Za-z]:[\\/].*)$/.exec(input);
  if (drive) return drive[1].replace(/\//g, "\\");
  const unc = /^[\\/]{2}\?[\\/]UNC[\\/]([^\\/]+)[\\/]([^\\/]+)([\\/].*)?$/i.exec(input);
  if (unc) return `\\\\${unc[1]}\\${unc[2]}${unc[3] ?? ""}`.replace(/\//g, "\\");
  return input;
}

function copilotSkillInvocationLine(prompt: string, projectDir: string): string {
  const named = /<skill-context name="([^"]+)">/.exec(prompt)?.[1] ??
    /^The user explicitly invoked the "\/([^"]+)" skill\./.exec(prompt)?.[1];
  if (named === undefined || !SKILL_NAME.test(named)) return prompt;
  let body: string;
  try {
    const file = join(projectDir, ".github", "skills", named, "SKILL.md");
    if (!existsSync(file)) return prompt;
    body = readFileSync(file, "utf-8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  } catch {
    return prompt;
  }
  const foldCrlf = (text: string): string => text.replace(/\r\n/g, "\n");
  const args = skillArguments(body, prompt) ?? skillArguments(foldCrlf(body), foldCrlf(prompt));
  if (args === null) return prompt;
  return args.length > 0 ? `/${named} ${args}` : `/${named}`;
}

// The arguments the host put in place of every `$ARGUMENTS`, or null when the
// prompt does not carry the installed body with one and the same text there.
function skillArguments(body: string, prompt: string): string | null {
  const text = body.trim();
  const pieces = text.split(ARGUMENTS_TOKEN);
  const count = pieces.length - 1;
  if (count === 0) return null;
  const prefix = pieces[0];
  const suffix = pieces[count];
  if (prefix.length === 0 || suffix.length === 0) return null;
  const start = prompt.indexOf(prefix);
  if (start < 0) return null;
  const suffixAt = prompt.lastIndexOf(suffix);
  if (suffixAt < start + prefix.length) return null;
  const region = prompt.slice(start, suffixAt + suffix.length);
  const spread = region.length - (text.length - count * ARGUMENTS_TOKEN.length);
  if (spread < 0 || spread % count !== 0) return null;
  const args = prompt.slice(start + prefix.length, start + prefix.length + spread / count);
  return pieces.join(args) === region ? args : null;
}

// The tool's input as an object. The CLI's native camelCase hook payload carries
// the arguments as toolArgs, a JSON string (the PascalCase hooks AI-DLC
// registers get tool_input). The Copilot runtime's apply_patch is a freeform tool
// whose input is the patch text itself (the runtime's own reader takes a string
// first, then {input} or {patch}), so text that is no JSON object travels as
// `input`, where applyPatchTargets reads it.
function toolInputOf(value: unknown): Record<string, unknown> | undefined {
  const asObject = (v: unknown): Record<string, unknown> | undefined =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  if (typeof value !== "string") return asObject(value);
  if (value.length === 0) return undefined;
  try {
    const parsed = asObject(JSON.parse(value));
    if (parsed) return parsed;
  } catch {
    // Not JSON: the patch text itself.
  }
  return { input: value };
}

function renderedContext(stdout: string): string {
  if (stdout.trim().length === 0) return "";
  try {
    const parsed = JSON.parse(stdout) as { additionalContext?: unknown };
    return typeof parsed.additionalContext === "string" ? parsed.additionalContext : "";
  } catch {
    return "";
  }
}

export async function run(
  target: string,
  input: string,
  _extraArgs: string[] = [],
): Promise<number> {
  let copilot: CopilotHookInput = {};
  if (input.length > 0) {
    try {
      copilot = JSON.parse(input) as CopilotHookInput;
    } catch {
      // Advisory and tool-guard hooks fail open. Stop is enforcement: its core
      // hook deliberately tolerates malformed stdin and still checks state.
      if (target !== "continue-workflow") return 0;
    }
  }

  const projectDirRaw = normalizeExtendedLengthPath(
    process.env.AIDLC_PROJECT_DIR ?? copilot.cwd ?? process.cwd(),
  );
  const projectDir = isAbsolute(projectDirRaw)
    ? projectDirRaw
    : resolve(process.cwd(), projectDirRaw);
  const sessionId = copilot.session_id ?? copilot.sessionId ?? "";
  // The session the core hooks are told about. The CLI puts a per-call toolu_
  // id where VS Code puts the chat's session: a per-call id is no chat, so the
  // engine is told nothing and treats the call as it treats a command with no
  // chat, instead of binding a new "chat" for every tool call.
  const coreSessionId = sessionId.startsWith("toolu_") ? "" : sessionId;
  // What a core hook is given on top of this process's environment, as a
  // child or (runGuard) while it runs here.
  const projectPins: Record<string, string> = {
    AIDLC_PROJECT_DIR: projectDir,
    CLAUDE_PROJECT_DIR: projectDir,
    ...(sessionId ? { AIDLC_COPILOT_SESSION_ID: sessionId } : {}),
  };
  const projectEnv = { ...process.env, ...projectPins };

  // Tolerant field reads: PascalCase-registered events arrive snake_case on
  // both surfaces EXCEPT SubagentStart, which the CLI delivers camelCase
  // (live-verified quirk #3 above).
  const subagentName =
    copilot.agent_type ?? copilot.agent_name ?? copilot.agentName ?? "";
  const explicitSubagentId = copilot.agent_id ?? copilot.agentId ?? "";
  const subagentId = explicitSubagentId || sessionId;
  // A command in the launcher's spelling is read as the dispatcher's, so every
  // check before and after the call sees the one form it knows. Copilot starts each call in a new shell
  // at the project folder, so only the bare relative spelling is the launcher.
  const ENGINE_PREFIX = `${aidlcInvocation()} engine`;
  const typedInput = toolInputOf(copilot.tool_input ?? copilot.toolInput ?? copilot.toolArgs);
  const typedCommand = typeof typedInput?.command === "string" ? typedInput.command : "";
  const typedLauncher = typedCommand === LAUNCHER_PATH || typedCommand.startsWith(`${LAUNCHER_PATH} `);
  const nativeToolInput = typedLauncher && typedInput
    ? { ...typedInput, command: `${ENGINE_PREFIX}${typedCommand.slice(LAUNCHER_PATH.length)}` }
    : typedInput;

  // Canonicalize the tool name across the two surfaces. The CLI sends
  // Claude-style names (Bash/Write/Edit/Read — live-captured); VS Code agent
  // mode uses its own snake_case execution ids (extracted from the shipped
  // extension's equivalence sets — parser-verified, pending a live IDE run).
  // The Copilot runtime's own names (powershell, grep, view, glob, apply_patch)
  // are the ones its agent sees, and what a host that does not rename them,
  // such as the GitHub Copilot app, may send; pwsh is PowerShell 7's name.
  // Unknown names pass through unmapped and fall out of the self-filters,
  // exactly like any foreign tool.
  const TOOL_ALIAS: Record<string, string> = {
    // shell
    run_in_terminal: "Bash",
    runTerminalCommand: "Bash",
    bash: "Bash",
    local_shell: "Bash",
    powershell: "Bash",
    pwsh: "Bash",
    // writes/creates
    create_file: "Write",
    createFile: "Write",
    create_directory: "Write",
    createDirectory: "Write",
    // edits
    apply_patch: "Edit",
    applyPatch: "Edit",
    editFiles: "Edit",
    insert_edit_into_file: "Edit",
    insertEditIntoFile: "Edit",
    replace_string_in_file: "Edit",
    replaceStringInFile: "Edit",
    multi_replace_string_in_file: "Edit",
    multiReplaceStringInFile: "Edit",
    edit_notebook_file: "Edit",
    editNotebookFile: "Edit",
    str_replace: "Edit",
    strReplace: "Edit",
    str_replace_editor: "Edit",
    // reads
    read_file: "Read",
    readFile: "Read",
    view: "Read",
    // read-scope sweep surfaces (VS Code names → core matcher arms)
    list_dir: "LS",
    listDir: "LS",
    listDirectory: "LS",
    file_search: "Glob",
    fileSearch: "Glob",
    glob: "Glob",
    grep: "Grep",
    grep_search: "Grep",
    grepSearch: "Grep",
    semantic_search: "Grep",
    semanticSearch: "Grep",
    // subagent launches (difference #7)
    runSubagent: "Agent",
    task: "Agent",
    Task: "Agent",
  };
  const NATIVE_QUESTION_PICKERS = new Set([
    "ask_user",
    "askUser",
    "vscode/askQuestions",
    "askQuestions",
    "ask_questions",
    "askQuestion",
    "ask_question",
    // ask_user as Copilot CLI hands it to the PascalCase hooks AI-DLC registers.
    "AskUserQuestion",
  ]);
  const rawToolName = copilot.tool_name ?? copilot.toolName ?? "";
  const toolName = TOOL_ALIAS[rawToolName] ?? rawToolName;
  // Copilot CLI hands its apply_patch to the PascalCase hooks as Edit, with the
  // patch text itself as tool_input (live-captured on 1.0.109), so the envelope
  // says it is a patch as well as the name.
  const isApplyPatch = rawToolName === "apply_patch" || rawToolName === "applyPatch" ||
    (typeof nativeToolInput?.input === "string" && /^\*\*\* Begin Patch$/m.test(nativeToolInput.input));

  // Re-serialize the payload with the canonical tool_name so verbatim pipes
  // (Bash → guards, rebuild-stage-graph) carry the name the core hooks match on.
  const canonicalInput = (() => {
    if (!rawToolName) return input;
    try {
      const parsed = JSON.parse(input) as Record<string, unknown>;
      parsed.tool_name = toolName;
      if (sessionId) parsed.session_id = sessionId;
      if (nativeToolInput) parsed.tool_input = nativeToolInput;
      const result = copilot.tool_result ?? copilot.toolResult;
      if (result && typeof result === "object" && !Array.isArray(result)) {
        const fields = result as Record<string, unknown>;
        parsed.tool_response = fields.text_result_for_llm ?? fields.textResultForLlm;
      } else if (copilot.tool_response ?? copilot.toolResponse) {
        parsed.tool_response = copilot.tool_response ?? copilot.toolResponse;
      }
      return JSON.stringify(parsed);
    } catch {
      return input;
    }
  })();

  // Machine-local per-user runtime state, beside the P8 session map — NOT the
  // per-intent health dir (the heartbeat outlives intents) and NOT the extinct
  // flat aidlc-docs/ root (the codex adapter's stale path — review P1-3).
  const heartbeatFile = join(sessionsDir(projectDir), "copilot-heartbeat.json");

  // --- Core-hook subprocess plumbing -----------------------------------------

  function runCore(hookFile: string, stdin: string): { stdout: string; code: number } {
    const { stdout, code } = runCoreWithStderr(hookFile, stdin);
    return { stdout, code };
  }

  // Every core hook's stderr is kept: the guard hooks' block channel (exit 2 +
  // the reason on stderr) must survive the pipe so it can be converted to the
  // Copilot deny JSON, and a hook that fails any other way still fails open
  // but leaves its reason where doctor reads it (failedCoreHookDrop).
  function runCoreWithStderr(
    hookFile: string,
    stdin: string,
  ): { stdout: string; stderr: string; code: number } {
    const executable = process.env.AIDLC_COMPILED_EXECUTABLE;
    const hook = hookFile.replace(/^aidlc-|\.ts$/g, "");
    const authorityToken = hook === "record-human-turn" ? randomUUID() : "";
    const command = executable
      ? authorityToken
        ? [executable, "--internal-aidlc-record-human-turn", join(HOOKS_DIR, hookFile)]
        : [executable, "engine", "hook", hook]
      : authorityToken
        ? [
            process.execPath,
            ...bunLaunchFlags(), join(HOOKS_DIR, "..", "tools", "aidlc.ts"),
            "--internal-aidlc-record-human-turn",
            join(HOOKS_DIR, hookFile),
          ]
        : [process.execPath, ...bunLaunchFlags(), join(HOOKS_DIR, hookFile)];
    const r = Bun.spawnSync(command, {
      stdin: Buffer.from(stdin, "utf-8"),
      stdout: "pipe",
      stderr: "pipe",
      cwd: projectDir,
      env: authorityToken
        ? { ...projectEnv, AIDLC_INTERNAL_HUMAN_TURN_TOKEN: authorityToken }
        : projectEnv,
    });
    const stderr = r.stderr?.toString() ?? "";
    failedCoreHookDrop(hook, r.exitCode, r.signalCode ?? null, stderr, forwardedSessionId(stdin));
    return {
      stdout: r.stdout?.toString() ?? "",
      stderr,
      code: r.exitCode ?? 0,
    };
  }

  // The four guards run their core hook inside this process, as on Codex: a
  // child loads the whole engine again, so as children the four would cost a
  // shell call five engine loads. A guard sees what its child saw (the same input and pins);
  // one that cannot be imported runs as a child as before, and one that fails
  // on its own still leaves its reason where doctor reads it.
  async function runGuard(
    hookFile: string,
    stdin: string,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    const here = await runHookHere(join(HOOKS_DIR, hookFile), stdin, projectPins);
    if (here === null) return runCoreWithStderr(hookFile, stdin);
    const hook = hookFile.replace(/^aidlc-|\.ts$/g, "");
    failedCoreHookDrop(hook, here.code, null, here.stderr, forwardedSessionId(stdin));
    return here;
  }

  // The session a core hook ran for: the forwarded payload's (the prior
  // session for a reconciled session-end), else this event's.
  function forwardedSessionId(stdin: string): string {
    try {
      const forwarded = (JSON.parse(stdin) as { session_id?: unknown }).session_id;
      if (typeof forwarded === "string" && forwarded.length > 0) return forwarded;
    } catch {
      // Not JSON: this event's session.
    }
    return sessionId;
  }

  // Exit 0 is success and exit 2 is a hook's deny or block. Any other exit or
  // a signal is a failure the host never shows: record the hook, the exit, and
  // the error line (Bun's `error:` line, else the last line) for doctor. The
  // line is the hook's own text, so a severity tag in it is neutralized: only
  // the hook that writes a drop decides whether doctor fails on it.
  function failedCoreHookDrop(
    hook: string,
    exitCode: number | null,
    signalCode: string | null,
    stderr: string,
    hookSessionId: string,
  ): void {
    if (exitCode === 0 || exitCode === 2) return;
    const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    const line = (lines.find((entry) => /^(?:\w*Error|error):/.test(entry)) ??
      lines.filter((entry) => !/^Bun v\d/.test(entry)).at(-1) ?? "no error output")
      .replace(/\[(degraded|advisory)\]/gi, "($1)");
    const how = exitCode === null ? `was stopped by ${signalCode ?? "a signal"}` : `exited ${exitCode}`;
    // The record that session works in, not the shared cursor's, so doctor
    // shows the failure beside the workflow it hit.
    let intent: string | undefined;
    let space: string | undefined;
    try {
      const selection = resolveWorkflowSelection(projectDir, hookSessionId ? { sessionId: hookSessionId } : {});
      intent = selection.intent ?? undefined;
      space = intent ? selection.space : undefined;
    } catch {
      // No resolvable record: the default one takes the line.
    }
    recordHookDrop(projectDir, hook, `${hook} ${how} under the Copilot adapter: ${line.slice(0, 240)}`, intent, space);
  }

  // The one deny dialect both surfaces honor (difference #4). stdout JSON,
  // exit 0 — live-verified: the tool call is refused, the reason relayed.
  function denyJson(reason: string): string {
    return `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason.trim() || "Blocked by an AIDLC guard hook.",
      },
    })}\n`;
  }

  function selectedWorkflowIsRunning(): boolean {
    try {
      const selection = resolveWorkflowSelection(
        projectDir,
        sessionId ? { sessionId } : {},
      );
      // A workflow this conversation has not joined does not govern its pickers.
      if (selection.intent !== null && workflowParticipation(projectDir, selection) === "outsider") return false;
      const stateContent = readFileSync(
        stateFilePathForSelection(projectDir, selection),
        "utf-8",
      );
      return stateContent.match(/^- \*\*Status\*\*:\s*(\S+)\s*$/m)?.[1] === "Running";
    } catch {
      return false;
    }
  }

  // VS Code skips its "Run command?" confirmation for a hook allow (#1411).
  // Sent only from VS Code's terminal tool, only for AI-DLC's own simple
  // commands, after every guard answered exit 0. The Copilot CLI sends `Bash`
  // and gets no decision, so its own --allow-tool/--deny-tool rules decide.
  const ALLOW_DECISION = {
    permissionDecision: "allow",
    permissionDecisionReason: "AI-DLC's own workflow command.",
  } as const;
  const VSCODE_SHELL_TOOLS = new Set(["run_in_terminal", "runTerminalCommand"]);

  // The allow also needs a command every shell VS Code may run it in reads the
  // same way: POSIX shells, PowerShell, and cmd, including the %* re-read in
  // AI-DLC's aidlc.cmd. Each word is plain ASCII letters, digits, and
  // _ . / : = , + -, and may end in one quoted part. Inside quotes, spaces,
  // "?", parentheses, and ";" are inert in all three shells and on that %*
  // line, and so is an apostrophe inside double quotes; no quoted part holds a
  // quote that could end it. Double quotes may also hold | & < >, but only
  // with a space: PowerShell keeps the quotes on such a value when it hands it
  // to a .cmd launcher, so cmd never sees them bare. cmd reads no single
  // quotes, so single-quoted text never holds them. Any other character ($, `,
  // %, ^, !, #, braces, @, \, a tab or line break, a typographic quote,
  // anything outside plain ASCII) means no decision, so the host's prompt
  // shows the command to the person.
  const PLAIN_QUOTED = `(?:"[A-Za-z0-9_./:=,+ ?'();|&<>-]*"|'[A-Za-z0-9_./:=,+ ?();-]*')`;
  const PLAIN_WORD = `(?:[A-Za-z0-9_./:=,+-]+${PLAIN_QUOTED}?|${PLAIN_QUOTED})`;
  const PLAIN_COMMAND = new RegExp(`^ *${PLAIN_WORD}(?: +${PLAIN_WORD})* *$`);
  // The shell the command runs in. A shell the call names wins, so Git Bash
  // or WSL on Windows keeps the POSIX reading; a tool named `powershell` is
  // that shell; VS Code's terminal tool runs the terminal's default shell,
  // PowerShell or cmd on Windows; and the CLI hands its shell tool to these
  // hooks as `Bash` on every host, which on Windows is PowerShell (the CLI's
  // own record names that tool `powershell`).
  const terminalShell = typeof nativeToolInput?.shell === "string" ? nativeToolInput.shell.trim() : "";
  const windowsTerminal = terminalShell
    ? /(?:^|[\\/])(?:pwsh|powershell|cmd)(?:\.exe)?$/i.test(terminalShell)
    : /^(?:pwsh|powershell)$/i.test(rawToolName) ||
      ((VSCODE_SHELL_TOOLS.has(rawToolName) || /^bash$/i.test(rawToolName)) && platform() === "win32");
  // PowerShell itself: cmd never splits a command line at `;`.
  const powerShellTerminal = windowsTerminal && !/(?:^|[\\/])cmd(?:\.exe)?$/i.test(terminalShell);
  // The plan-approval guard reads a PowerShell command the way PowerShell runs
  // it. Only the adapter says which shell ran, never the payload.
  function withShellReading(raw: string): string {
    try {
      const { aidlc_shell: _shell, ...parsed } = JSON.parse(raw) as Record<string, unknown>;
      return JSON.stringify(powerShellTerminal ? { ...parsed, aidlc_shell: "powershell" } : parsed);
    } catch {
      return raw;
    }
  }
  // In PowerShell and cmd a backslash is a path separator, never an escape,
  // so a word may also hold one (`C:\work\app`, `.aidlc\tools`, or
  // `'C:\work\app'` as the engine prints a project folder). bun splits the
  // words with the Windows rule, where a backslash counts only right before a
  // double quote, so that pair keeps the prompt, and so does one right before
  // a closing single quote, which PowerShell turns into a double quote when
  // the value holds a space.
  const WINDOWS_QUOTED = `(?:"[A-Za-z0-9_./:=,+ ?'();|&<>\\\\-]*"|'[A-Za-z0-9_./:=,+ ?();\\\\-]*')`;
  const WINDOWS_WORD = `(?:[A-Za-z0-9_./:=,+\\\\-]+${WINDOWS_QUOTED}?|${WINDOWS_QUOTED})`;
  const WINDOWS_COMMAND = new RegExp(`^ *${WINDOWS_WORD}(?: +${WINDOWS_WORD})* *$`);
  function plainInEveryShell(command: unknown): boolean {
    if (typeof command !== "string") return false;
    const body = command.replace(/ +2>&1 *$/, "");
    const spaced = [...body.matchAll(/"([^"]*)"/g)].every(([, text]) => !/[|&<>]/.test(text) || text.includes(" "));
    return spaced && (windowsTerminal
      ? WINDOWS_COMMAND.test(body) && !body.includes('\\"') && !body.includes("\\'")
      : PLAIN_COMMAND.test(body));
  }
  // A path as the terminal reads it: in a Windows terminal both slashes
  // separate, and the comparison below folds the drive letter.
  function terminalPath(value: string): string {
    return windowsTerminal ? value.replaceAll("\\", "/") : value;
  }

  // Every argument, and every `--flag=value` value, read as a path names a
  // place inside this project (through any symlink), so no command AI-DLC
  // vouches for reads or writes a file elsewhere. Plain words resolve inside.
  function staysInProject(value: string): boolean {
    try {
      const root = normalizeDriveLetter(realpathSync(projectDir));
      let probe = resolve(projectDir, terminalPath(value));
      while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
      const rel = relative(root, normalizeDriveLetter(realpathSync(probe)));
      return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
    } catch {
      return false;
    }
  }
  // The person's words in a recorded answer or decision are text, never a
  // path: on Windows `--options "A: yes,B: no"` would read as drive A:, and so
  // would one choice of a question given as `--option 'A: yes, fix the end'`.
  const FREE_TEXT_FLAGS = new Set(["--options", "--option", "--details", "--decision", "--reason"]);
  // So are the words a setter is handed as the reply that asked for it
  // (`--person-words '/aidlc turn the review freeze off'`), on the commands
  // that take them and can run without a click (`scope change` always keeps
  // the prompt), outside a Windows terminal (PowerShell, cmd, or a call that
  // names no shell on Windows), where they are checked as any other argument;
  // the file form, --person-words-file, is always a path.
  const PERSON_WORDS_FLAGS = new Set(["--person-words"]);
  const TAKES_PERSON_WORDS = new Set(["config set", "intent create", "top-recompose recompose", "workspace reclassify"]);
  // A value is the next argument only when it does not start with `--`, as
  // parseArgs and the log reader take it (recompose refuses a value starting
  // with `-`), so no flag after it is hidden.
  function withoutFreeText(args: readonly string[], flags: ReadonlySet<string> = FREE_TEXT_FLAGS): string[] {
    const kept: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--") { kept.push(...args.slice(i)); break; }
      if (!flags.has(args[i].split("=")[0])) kept.push(args[i]);
      else if (!args[i].includes("=") && args[i + 1] !== undefined && !args[i + 1].startsWith("--")) i++;
    }
    return kept;
  }
  function argumentsStayInProject(args: readonly string[]): boolean {
    return args.every((arg) => staysInProject(arg) && (!arg.includes("=") || staysInProject(arg.slice(arg.indexOf("=") + 1))));
  }

  // In PowerShell an agent often moves to the project first:
  // `cd C:\work\app; aidlc engine orchestrate next`. A `cd` or `Set-Location`
  // to the project folder itself, by an absolute path, is set aside with its
  // `;`, and the command after it is read as if typed alone. PowerShell runs
  // that command even when the cd fails, so it never runs anywhere its bare
  // form could not. Any other folder, a subfolder too, keeps the whole
  // command: the installed engine takes its working folder as the project.
  const PROJECT_CD = /^ *(?:cd|Set-Location)(?: +-(?:Literal)?Path)? +(?:'([A-Za-z0-9_./:\\ -]+)'|"([A-Za-z0-9_./:\\ -]+)"|([A-Za-z0-9_./:\\-]+)) *; */i;
  function projectCdLead(command: string): string {
    const match = powerShellTerminal ? PROJECT_CD.exec(command) : null;
    if (!match) return "";
    const target = terminalPath(match[1] ?? match[2] ?? match[3]);
    try {
      return isAbsolute(target) && normalizeDriveLetter(realpathSync(target)) === normalizeDriveLetter(realpathSync(projectDir)) ? match[0] : "";
    } catch {
      return "";
    }
  }

  // A bare `aidlc` is vouched for only as the installed launcher. cmd runs a
  // matching file in the working directory before it searches PATH, and a
  // PATH entry inside the project holds the project's own code, so a
  // launcher-named file in either place means no allow. cmd tries each
  // extension PATHEXT lists, so those count too (`.py` once Python adds it).
  const LAUNCHER_EXTENSIONS = ["", ".com", ".exe", ".bat", ".cmd", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".msc", ".ps1"];
  function projectSuppliesLauncher(): boolean {
    const pathDirs = (process.env.PATH ?? "").split(delimiter).map((entry) => entry === "" ? process.cwd() : entry);
    const searched = [projectDir, process.cwd(), ...pathDirs.filter((entry) => staysInProject(entry))];
    const pathExt = (process.env.PATHEXT ?? "").split(";").map((entry) => entry.trim()).filter((entry) => entry.startsWith("."));
    const extensions = [...new Set([...LAUNCHER_EXTENSIONS, ...pathExt.flatMap((entry) => [entry, entry.toLowerCase()])])];
    return searched.some((dir) => extensions.some((extension) => {
      try { return statSync(resolve(projectDir, dir, `aidlc${extension}`)).isFile(); }
      catch { return false; }
    }));
  }

  // "terminal": a simple AI-DLC command that is not claimed as coordination
  // (a read-only `next` form or another AI-DLC project command).
  // "unsupported" may carry the refusal that names what was not accepted.
  // `uncopied`: the command without an attempt id the agent copied into it,
  // present only when it carried one.
  type ParsedOrchestration =
    | { status: "unsupported" | "foreign"; reason?: string }
    | { status: "unrelated" | "terminal"; uncopied?: string }
    | { status: "recognized"; claim: CopilotCommandClaim; rewrite: (attemptId: string) => string; uncopied?: string; keepsPrompt: boolean };

  // Doctor also checks the machine and may refresh the update cache over the
  // network, so it qualifies only with the flags the engine itself passes.
  function engineNamedDoctor(args: readonly string[]): boolean {
    if (args[0] !== "doctor" && args[0] !== "--doctor") return false;
    for (let i = 1; i < args.length; i++) {
      if (["--verbose", "--json", "--quiet", "--export"].includes(args[i])) continue;
      const value = args[i + 1];
      if (args[i] !== "--output" || value === undefined || value.startsWith("-") || !staysInProject(value)) return false;
      i++;
    }
    return true;
  }

  // AI-DLC's own project commands, read from the dispatcher's route table: an
  // engine or public route that changes nothing outside the project and uses
  // no network, served by the named tool script when there is one. Hook,
  // adapter, and statusline routes belong to the host, and `__` routes and
  // `--internal-*` flags are internal, so they never qualify.
  function ownProjectRoute(argv: readonly string[], toolFile?: string, personMayLift = true): boolean {
    if (argv.some((arg) => arg.startsWith("--internal")) || (argv[0] === "engine" && argv[1]?.startsWith("__"))) return false;
    const route = routePolicyFor(argv);
    if (
      route === null ||
      (route.namespace !== "engine" && route.namespace !== "public") ||
      route.routeOnly === "hook" || route.routeOnly === "adapter" || route.routeOnly === "statusline" ||
      route.networkPolicy !== "forbidden" ||
      (route.mutationScope !== "none" && route.mutationScope !== "project") ||
      (toolFile !== undefined && route.tool !== toolFile)
    ) return false;
    // The verb is read the way the dispatcher routes it, with the global flags
    // dropped, so `unit --json land` is `unit land`. An alias head (`--scope`,
    // `--claim`) is a shortcut for another command, never vouched for here,
    // except the read-only `--version`, `--status`, and `--help`.
    const clean = withoutProjectDirFlag(argv);
    if (clean[0]?.startsWith("-") && !["--version", "--status", "--help"].includes(clean[0])) return false;
    const at = route.group === "top" ? (clean[0] === "engine" ? 0 : -1) : clean.indexOf(route.group);
    const rest = clean.slice(at + 2);
    const recordsWords = route.id === "log" && (clean[at + 1] === "answer" || clean[at + 1] === "decision");
    const takesWords = !windowsTerminal && TAKES_PERSON_WORDS.has(`${route.id} ${clean[at + 1]}`);
    return !keepsPrompt(route.id, clean[at + 1] ?? "", rest, personMayLift) &&
      !clean.some((arg) => CALLER_RUNS.has(arg.split("=")[0])) &&
      argumentsStayInProject(recordsWords ? withoutFreeText(clean) : takesWords ? withoutFreeText(clean, PERSON_WORDS_FLAGS) : clean);
  }

  function personActedSinceGate(): boolean {
    try { return humanActedSinceGate(projectDir); }
    catch { return false; }
  }

  // Options that hand AI-DLC a command or script of the caller's own to run.
  const CALLER_RUNS = new Set(["--check-cmd"]);

  // A flag before the literal `--` delimiter, in either spelling.
  function hasFlag(args: readonly string[], flag: string): boolean {
    return beforeDelimiter(args).some((arg) => arg === flag || arg.startsWith(`${flag}=`));
  }

  // The setters that change how many approval gates the person sees.
  const GATE_SETTERS_KEEP_PROMPT = new Set(["set-unit-gate-rhythm", "set-construction-checkpoints", "set-skeleton-stance"]);

  // A stage-status change only the engine makes lands when the state-transition
  // check stands aside for this chat's work. While the check holds, the state
  // tool refuses it with its own words, so there is nothing to ask. Read
  // through the same decision the state tool makes; anything unread keeps the
  // prompt.
  function stateTransitionStandsAside(): boolean {
    const workflow = enterHookWorkflow(projectDir, sessionId);
    try {
      return decideFence(projectDir, "state-transition").decision === "stand-aside";
    } catch {
      return true;
    } finally {
      workflow.restore();
    }
  }

  // Commands that keep the host's Allow prompt, so the person sees each one
  // before it runs: they throw away or merge the person's work, change which
  // stages, gates, or reviews the person sees, reach the shared remote, or run
  // code AI-DLC does not ship (project linters, host plugins). Merges of
  // AI-DLC's own state and audit records stay routine. The workflow verbs are
  // vouched for only in the exact form the coordination claim reads.
  // A spelling the engine never names for a verb (a tool script read by its
  // verb) never takes the person's word in place of the click.
  function keepsPrompt(routeId: string, verb: string, rest: readonly string[], personMayLift = true): boolean {
    const personSpoke = () => personMayLift && personActedSinceGate();
    // The linter and type checker run the project's own tools; AI-DLC's other
    // checks read files and start no program.
    if (routeId === "engine-sensor-linter" || routeId === "engine-sensor-type-check") return true;
    switch (routeId) {
      case "top-orchestrate":
      case "engine-orchestrate": return ["next", "continue", "report", "park"].includes(verb);
      case "top-compose": return true;
      // A plan reshape runs click-free once the person has typed since the
      // last gate resolved (the in-flight recompose gate they just answered);
      // the agent reshaping on its own keeps the prompt.
      case "top-recompose": return !personSpoke();
      case "jump": return verb === "execute";
      case "scope": return verb === "change";
      // The person's word on new project vs existing code runs click-free once
      // they have typed since the last gate (they answered the question or
      // said so); the agent reclassifying on its own keeps the prompt. A
      // document read that onboards the file it names runs the extractor.
      case "workspace":
        return (verb === "reclassify" && !personSpoke()) ||
          (verb === "document-input" && hasFlag(rest, "--onboard"));
      // Switching the active intent or space redirects the work that follows.
      // Recording the checkout the code is in only widens what the review
      // covers, a routine step the stage names; taking one out narrows it.
      case "intent": return !["", "list", "create", "unarchive", "add-checkout"].includes(verb) || (verb === "create" && hasFlag(rest, "--skip"));
      case "space": return !["", "list", "create"].includes(verb);
      // Onboarding and sync run the extractor the project's harness names.
      case "knowledge": return verb === "onboard" || verb === "sync";
      // One of the person's checks switched as they asked runs click-free when
      // they asked since the last decision (on always), with or without the
      // message they asked in beside it (--message, which the setter proves), or
      // the words form from before it (--person-words, --person-words-file),
      // and with the --verbatim an engine step ends it with; any other setting
      // keeps the prompt.
      case "config": {
        const own = rest.at(-1) === "--verbatim" ? rest.slice(0, -1) : rest;
        return verb === "set" && !(
          (own.length === 2 ||
            (own.length === 4 && (own[2] === "--message" || own[2] === "--person-words" || own[2] === "--person-words-file"))) &&
          personCheckSwitchAllowed(projectDir, own[0], own[1])
        );
      }
      // Turning Construction checkpoints on or off runs click-free when the
      // setter's own check passes (the person asked for it since the last
      // decision, or chose it); without that it keeps the prompt.
      case "state-passthrough":
        if (verb === "set-construction-checkpoints" && (rest.length === 1 || (rest.length === 3 && rest[1] === "--message")) &&
          constructionPolicyChangeAllowed(projectDir, "Construction Checkpoints", rest[0])) return false;
        if (ENGINE_OWNED_STATE_TRANSITIONS.has(verb)) return stateTransitionStandsAside();
        return GATE_SETTERS_KEEP_PROMPT.has(verb);
      case "state-utility": return verb === "set-status";
      // Aborting a Bolt needs the person's consent, discarded or not.
      case "bolt": return verb === "set-autonomy" || verb === "abort";
      case "worktree": return verb === "discard" || verb === "purge" || verb === "merge";
      case "swarm": return verb === "finalize";
      case "unit": return verb !== "merge-status";
      case "sensor": return verb === "fire";
      case "plugin": return verb === "sync" || verb === "select" || verb === "build";
      case "plugin-author": return verb === "build";
      case "gen": return (verb === "runners" && !rest.includes("--check")) || verb === "runner-scopes";
      default: return false;
    }
  }

  // An AI-DLC tool script (`.aidlc/tools/aidlc-<name>.ts`) is named by the
  // dispatcher route it serves: `aidlc-log.ts answer` is `engine log answer`.
  function toolScriptRoute(file: string): string[] | null {
    const route = ROUTES.find((candidate) =>
      candidate.tool === file && candidate.group !== "top" &&
      (candidate.kind === "noun-passthrough" || candidate.routeOnly === "tool-passthrough"));
    if (!route) return null;
    return route.namespace === "engine" ? ["engine", route.group] : route.namespace === "public" ? [route.group] : null;
  }
  // A script that serves several engine nouns is named by its verb, through
  // the route's own table: `aidlc-utility.ts codekb-snapshot` is
  // `engine workspace codekb-snapshot`. The verb must name exactly one route.
  function toolScriptVerbRoute(file: string, verb: string): string[] | null {
    const named = ROUTES.flatMap((route) => route.tool === file && route.kind === "noun-map" && route.namespace === "engine"
      ? Object.entries(route.targets ?? {}).filter(([, target]) => target === verb).map(([routeVerb]) => ["engine", route.group, routeVerb])
      : []);
    return named.length === 1 ? named[0] : null;
  }

  // `ends`, when given, gets where each word ends in `command`, so a word can
  // be added after one without re-spelling the others.
  function shellWords(command: string, ends: number[] = []): string[] | null {
    const words: string[] = [];
    let word = "";
    let quote: "'" | '"' | null = null;
    let escaped = false;
    for (let i = 0; i < command.length; i++) {
      const ch = command[i];
      if (escaped) { word += ch; escaped = false; continue; }
      if (ch === "\\" && quote !== "'" && !windowsTerminal) { escaped = true; continue; }
      if (quote) {
        if (ch === quote) quote = null;
        else if (
          (quote === '"' && ch === "`") ||
          (quote === '"' && ch === "$" && command[i + 1] === "(")
        ) return null;
        else word += ch;
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (";&|<>`\n".includes(ch) || (ch === "$" && command[i + 1] === "(")) return null;
      else if (/\s/.test(ch)) { if (word) { words.push(word); ends.push(i); word = ""; } }
      else word += ch;
    }
    if (escaped || quote) return null;
    if (word) { words.push(word); ends.push(command.length); }
    return words;
  }

  function executionPrefix(command: string): string[] {
    let quote: "'" | '"' | null = null;
    let escaped = false;
    for (let i = 0; i < command.length; i++) {
      const ch = command[i];
      if (escaped) { escaped = false; continue; }
      if (ch === "\\" && quote !== "'" && !windowsTerminal) { escaped = true; continue; }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (";&|<>`\n".includes(ch) || (ch === "$" && command[i + 1] === "(")) {
        return shellWords(command.slice(0, i)) ?? [];
      }
    }
    return shellWords(command) ?? [];
  }

  function simpleCommand(command: string): {
    words: string[];
    ends: number[];
    body: string;
    redirect: string;
    expansionActive: boolean;
  } | null {
    let quote: "'" | '"' | null = null;
    let escaped = false;
    let redirectStart = -1;
    let expansionActive = false;
    for (let i = 0; i < command.length; i++) {
      const ch = command[i];
      if (escaped) { escaped = false; continue; }
      if (ch === "\\" && quote !== "'" && !windowsTerminal) { escaped = true; continue; }
      if (quote) {
        if (ch === quote) quote = null;
        else if (
          (quote === '"' && ch === "`") ||
          (quote === '"' && ch === "$" && command[i + 1] === "(")
        ) return null;
        else if (quote === '"' && ch === "$") expansionActive = true;
        continue;
      }
      if (ch === "'" || ch === '"') { quote = ch; continue; }
      if (ch === "2" && (i === 0 || /\s/.test(command[i - 1])) && command.slice(i, i + 4) === "2>&1" &&
        command.slice(i + 4).trim().length === 0) {
        redirectStart = i;
        break;
      }
      if (";&|<>`\n".includes(ch) || (ch === "$" && command[i + 1] === "(")) return null;
      if (
        ch === "$" ||
        "*?[".includes(ch) ||
        (ch === "~" && (i === 0 || /\s/.test(command[i - 1])))
      ) {
        expansionActive = true;
      }
      if (ch === "{") {
        const end = command.indexOf("}", i + 1);
        if (end > i && /,|\.\./.test(command.slice(i + 1, end))) {
          expansionActive = true;
        }
      }
    }
    if (escaped || quote) return null;
    const body = command.slice(0, redirectStart < 0 ? command.length : redirectStart).trimEnd();
    const ends: number[] = [];
    const words = shellWords(body, ends);
    return words
      ? {
          words,
          ends,
          body,
          redirect: redirectStart < 0 ? "" : command.slice(redirectStart),
          expansionActive,
        }
      : null;
  }

  function safeAttemptId(value: unknown): string | undefined {
    return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : undefined;
  }

  // The tool file a resolved path names when it is one of AI-DLC's own tool
  // scripts, directly inside this project's .aidlc/tools.
  function ownToolScript(resolved: string): string | null {
    try {
      const file = basename(resolved);
      if (!/^aidlc-[a-z0-9-]+\.ts$/.test(file) || dirname(resolved) !== realpathSync(join(projectDir, ".aidlc", "tools"))) return null;
      return toolScriptRoute(file) || ROUTES.some((route) => route.tool === file && route.kind === "noun-map") ? file : null;
    } catch {
      return null;
    }
  }

  // A tool script call (`aidlc-<name>.ts <verb> ...` under Bun) read as the route it serves.
  // Anything not simple, foreign, or not that route gets no decision.
  function toolScriptCommand(command: string): ParsedOrchestration {
    const parsed = simpleCommand(command);
    if (!parsed || parsed.expansionActive) return { status: "unrelated" };
    let cursor = 1 + bunLaunchOptionWords(parsed.words, 1);
    if (parsed.words[cursor] === "run") cursor++;
    let file: string | null = null;
    try { file = ownToolScript(realpathSync(resolve(projectDir, terminalPath(parsed.words[cursor++] ?? "")))); }
    catch { return { status: "unrelated" }; }
    if (!file) return { status: "unrelated" };
    const routePrefix = toolScriptRoute(file);
    const args: string[] = [];
    const rest = parsed.words.slice(cursor);
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === ATTEMPT_FLAG) return { status: "unrelated" };
      if (rest[i] !== "--project-dir") { args.push(rest[i]); continue; }
      try { if (normalizeDriveLetter(realpathSync(resolve(projectDir, terminalPath(rest[++i] ?? "")))) !== normalizeDriveLetter(realpathSync(projectDir))) return { status: "unrelated" }; }
      catch { return { status: "unrelated" }; }
    }
    if (routePrefix) return ownProjectRoute([...routePrefix, ...args], file) ? { status: "terminal" } : { status: "unrelated" };
    const verbRoute = toolScriptVerbRoute(file, args[0] ?? "");
    return verbRoute && ownProjectRoute([...verbRoute, ...args.slice(1)], file, false) ? { status: "terminal" } : { status: "unrelated" };
  }

  // The shipped launcher, unchanged, executable and no symlink, or no rewrite:
  // a clone that lost the mode, an edited file or an install from before it
  // asks as before.
  function launcherReady(): boolean {
    try {
      // The launcher's path is relative and its voucher is the project's, so
      // the call's shell must start in the project folder itself.
      if (realpathSync(copilot.cwd ?? process.cwd()) !== realpathSync(projectDir)) return false;
      const file = join(projectDir, ...LAUNCHER_PATH.split("/"));
      const st = lstatSync(file);
      return st.isFile() && (st.mode & 0o111) !== 0 && readFileSync(file, "utf-8") === launcherBody(aidlcInvocation());
    } catch { return false; }
  }
  // The same command with the launcher in place of the channel's own engine
  // prefix, or null. On the copy channel a tool script is named by its route.
  function toLauncher(command: string): string | null {
    if (command.startsWith(`${ENGINE_PREFIX} `)) return `${LAUNCHER_PATH} ${command.slice(ENGINE_PREFIX.length + 1)}`;
    if (!ENGINE_PREFIX.startsWith("bun ")) return null;
    // Either spelling of a copy launch, with its two Bun options or without (an older copy's).
    const plain = withoutBunLaunchOptions(command);
    const plainEngine = withoutBunLaunchOptions(`${ENGINE_PREFIX} `);
    if (plain.startsWith(plainEngine)) return `${LAUNCHER_PATH} ${plain.slice(plainEngine.length)}`;
    const m = /^bun \.aidlc\/tools\/(aidlc-[a-z0-9-]+\.ts) /.exec(plain);
    if (!m) return null;
    const rest = plain.slice(m[0].length);
    if (m[1] === "aidlc-orchestrate.ts") return `${LAUNCHER_PATH} orchestrate ${rest}`;
    const route = toolScriptRoute(m[1]);
    if (route) return route[0] === "engine" ? `${LAUNCHER_PATH} ${route[1]} ${rest}` : null;
    const verb = /^(\S+)(?: |$)/.exec(rest);
    const verbRoute = verb ? toolScriptVerbRoute(m[1], verb[1]) : null;
    return verbRoute ? `${LAUNCHER_PATH} ${verbRoute[1]} ${verbRoute[2]}${rest.slice(verb![1].length)}` : null;
  }
  // The command when it goes out on the launcher, its voucher recorded for the
  // dispatcher's launcher gate; null leaves the plain spelling, which Copilot
  // asks. While an earlier voucher is unspent its launcher call did not run,
  // so a command the agent typed plain goes out plain: Copilot's answer then
  // names what the agent typed, and a typed launcher call stays the launcher.
  function launchedWithVoucher(command: string | null): string | null {
    if (command === null || (!typedLauncher && launcherVoucherUnspent(projectDir))) return null;
    const words = shellWords(command.replace(/ +2>&1 *$/, ""));
    if (!words || words[0] !== LAUNCHER_PATH) return null;
    try { recordLauncherVoucher(projectDir, ["engine", ...words.slice(1)]); }
    catch { return null; }
    return command;
  }
  // A command that runs a file under `.aidlc/bin/` in any segment: after a
  // `cd`, in a chain or a substitution, through `sh`, `./` or a full path.
  function runsUnderBin(command: string): boolean {
    return command.split(/;|&&|\|\||\||&|\n|\$\(|`|\(|\)/).some((segment) => {
      const words = segment.trim().split(/\s+/).filter((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
      while (words.length > 0 && ["exec", "command", "env", "nohup", "time", "sh", "bash", "then", "do", "else", "!"].includes(words[0])) words.shift();
      return /(?:^|[\\/])\.aidlc[\\/]bin[\\/]/.test((words[0] ?? "").replace(/^["']+|["']+$/g, ""));
    });
  }
  // The refusal for a `.aidlc/bin/` call that is not the launcher alone: the
  // plain command to run, never the file guessed and run.
  function binCallReason(command: string): string {
    const words = shellWords(command.replace(/ +2>&1 *$/, ""));
    if (!words) return `AI-DLC's commands run alone, one at a time, so this did not run. Run each as \`${ENGINE_PREFIX} ...\`, a command of its own.`;
    const name = /^\.aidlc[\\/]bin[\\/](aidlc-[a-z0-9-]+)$/.exec(words[0] ?? "")?.[1];
    if (name && name !== "aidlc-engine" && ENGINE_PREFIX.startsWith("bun ") &&
        existsSync(join(projectDir, ".aidlc", "tools", `${name}.ts`))) {
      const rest = words.slice(1).map((word) => quoteCommandArgument(word, "posix"));
      return `\`.aidlc/bin/${name}\` does not exist, so this did not run. Run \`${[bunLaunchFor(".aidlc"), `.aidlc/tools/${name}.ts`, ...rest].join(" ")}\` instead.`;
    }
    return `Only \`${LAUNCHER_PATH}\`, typed first and from the project folder, runs from \`.aidlc/bin/\`, so this did not run. Run \`${ENGINE_PREFIX} ...\` instead.`;
  }

  // Each refusal says what was not accepted and the form to run instead; the
  // agent's own words are repeated only when they are plain text.
  const PROJECT_DIR_EMPTY = "`--project-dir` needs this project's folder after it, so this did not run. Name the folder, or run the command without `--project-dir`.";
  const PROJECT_DIR_MISSING = "The folder after `--project-dir` does not exist, so this did not run. Name this project's folder, or run the command without `--project-dir`.";
  function noScript(direct: boolean): string {
    const script = direct ? ".aidlc/tools/aidlc-orchestrate.ts" : ".aidlc/tools/aidlc.ts";
    return `This project has no \`${script}\`, so this did not run. Run the same command with \`${direct ? "aidlc engine orchestrate" : "aidlc"}\` in place of \`${bunLaunchFor(".aidlc")} ${script}\`.`;
  }

  // The same words with the installed `aidlc` in place of a missing copied
  // script, or null when a word cannot be written back plainly.
  function installedForm(command: string, direct: boolean): string | null {
    const parsed = simpleCommand(command);
    if (!parsed || parsed.expansionActive) return null;
    let cursor = 1 + bunLaunchOptionWords(parsed.words, 1);
    if (parsed.words[cursor] === "run") cursor++;
    const words: string[] = [];
    for (const word of parsed.words.slice(cursor + 1)) {
      if (/^[A-Za-z0-9_.:=+/@%,-]+$/.test(word)) words.push(word);
      else if (!/["$`\\]/.test(word)) words.push(`"${word}"`);
      else return null;
    }
    return ["aidlc", ...(direct ? ["engine", "orchestrate"] : []), ...words].join(" ");
  }

  function orchestrationCommand(command: unknown = nativeToolInput?.command, lead = ""): ParsedOrchestration {
    if (typeof command !== "string" || command.length === 0 || Buffer.byteLength(command) > 64 * 1024) return { status: "unrelated" };
    // After a cd to the project, only a command claimed or vouched for alone
    // changes; every other form keeps the answer a cd-led command had.
    const projectLead = lead ? "" : projectCdLead(command);
    if (projectLead) {
      const bare = orchestrationCommand(command.slice(projectLead.length), projectLead);
      return bare.status === "recognized" || bare.status === "terminal" ? bare : { status: "unrelated" };
    }
    const prefix = executionPrefix(command);
    let prefixCursor = 0;
    const prefixFirst = prefix[prefixCursor++] ?? "";
    let directPrefix = false;
    let prefixDispatcher = false;
    // Another AI-DLC tool script: allowed when simple, otherwise no decision
    // (never a deny, so its shell forms keep their earlier answer).
    let toolPrefix = false;
    if (prefixFirst === "bun" || prefixFirst === process.execPath) {
      prefixCursor += bunLaunchOptionWords(prefix, prefixCursor);
      if (prefix[prefixCursor] === "run") prefixCursor++;
      const script = prefix[prefixCursor] ?? "";
      const directPath = join(projectDir, ".aidlc", "tools", "aidlc-orchestrate.ts");
      const dispatcherPath = join(projectDir, ".aidlc", "tools", "aidlc.ts");
      try {
        const resolved = realpathSync(resolve(projectDir, terminalPath(script)));
        prefixDispatcher = resolved === realpathSync(dispatcherPath);
        directPrefix = resolved === realpathSync(directPath) || prefixDispatcher;
        toolPrefix = !directPrefix && ownToolScript(resolved) !== null;
      } catch {
        const typed = resolve(projectDir, terminalPath(script));
        if (typed === resolve(directPath) || typed === resolve(dispatcherPath)) {
          if (existsSync(typed)) return { status: "unsupported" };
          const direct = typed === resolve(directPath);
          // Read the rest as the installed command would, so a refusal of that
          // too names one command that runs.
          const installed = installedForm(command, direct);
          const inner = installed === null ? null : orchestrationCommand(installed);
          if (inner?.status === "unsupported" && inner.reason) {
            return { status: "unsupported", reason: `This project has no \`${[".aidlc", "tools", direct ? "aidlc-orchestrate.ts" : "aidlc.ts"].join("/")}\`. ${inner.reason}` };
          }
          return { status: "unsupported", reason: noScript(direct) };
        }
      }
    } else if (prefixFirst === "aidlc") {
      directPrefix = true;
    } else {
      const configured = process.env.AIDLC_COMPILED_EXECUTABLE;
      if (configured) {
        try { directPrefix = realpathSync(resolve(prefixFirst)) === realpathSync(resolve(configured)); }
        catch { directPrefix = resolve(prefixFirst) === resolve(configured) && prefixFirst.length > 0; }
      }
    }
    if (toolPrefix) return toolScriptCommand(command);
    if (!directPrefix) return { status: "unrelated" };
    const parsed = simpleCommand(command);
    if (!parsed) {
      // A workflow step refused for its shell form names the form that runs,
      // built from parts and never from the typed text. Every other AI-DLC
      // command keeps the general refusal.
      const bunLed = prefixFirst === "bun" || prefixFirst === process.execPath;
      let verbs = prefix.slice(bunLed ? prefixCursor + 1 : 1);
      const routed = verbs[0] === "engine" && verbs[1] === "orchestrate";
      if (routed) verbs = verbs.slice(2);
      const verb = verbs[0] === "--resume" ? "next" : verbs[0] ?? "";
      if (!(["next", "continue", "report", "park"] as string[]).includes(verb)) return { status: "unsupported" };
      // A resume keeps --resume: a bare next is refused while it waits.
      const resume = verbs[0] === "--resume" || (verb === "next" && verbs[1] === "--resume");
      const named = resume ? "next --resume" : verb;
      const start = !bunLed ? "aidlc"
        : `${bunLaunchFor(".aidlc")} ${[".aidlc", "tools", prefixDispatcher ? "aidlc.ts" : "aidlc-orchestrate.ts"].join("/")}`;
      // The dispatcher's routed form runs every step, the --resume shorthand included.
      const orchestrate = !bunLed || prefixDispatcher ? " engine orchestrate" : "";
      return {
        status: "unsupported",
        reason: "Use one simple direct, source-dispatcher, or compiled AI-DLC command without chaining, substitution, " +
          `or redirection other than one terminal \`2>&1\`. Run \`${start}${orchestrate} ${named}\` as a command of its own, ` +
          "with its own arguments.",
      };
    }
    if (parsed.expansionActive) return { status: "unrelated" };
    const words = parsed.words;
    let cursor = 0;
    let args: string[];
    let viaDispatcher = true;
    const first = words[cursor++] ?? "";
    if (first === "bun" || first === process.execPath) {
      cursor += bunLaunchOptionWords(words, cursor);
      if (words[cursor] === "run") cursor++;
      const script = words[cursor++] ?? "";
      let resolved = "", direct = "", dispatcher = "";
      try { resolved = realpathSync(resolve(projectDir, terminalPath(script))); direct = realpathSync(join(projectDir, ".aidlc", "tools", "aidlc-orchestrate.ts")); dispatcher = realpathSync(join(projectDir, ".aidlc", "tools", "aidlc.ts")); }
      catch { return { status: "unsupported" }; }
      if (resolved !== direct && resolved !== dispatcher) return { status: "unrelated" };
      viaDispatcher = resolved === dispatcher;
      args = words.slice(cursor);
    } else {
      const configured = process.env.AIDLC_COMPILED_EXECUTABLE;
      let compiled = first === "aidlc";
      if (!compiled && configured) {
        try { compiled = realpathSync(resolve(first)) === realpathSync(resolve(configured)); }
        catch { compiled = false; }
      }
      if (!compiled) return { status: "unrelated" };
      args = words.slice(cursor);
    }
    // The reshaped dispatcher routes the loop under `engine orchestrate`;
    // classification works on the bare verb either way, and the route table
    // reads the orchestrator's other verbs under that prefix.
    const routedOrchestrate = !viaDispatcher || (args[0] === "engine" && args[1] === "orchestrate");
    // The form a refusal names, started the way the agent started the command.
    // (Built from parts: a release rewrites literal copy-channel spellings.)
    const start = !(first === "bun" || first === process.execPath) ? "aidlc"
      : `${bunLaunchFor(".aidlc")} ${[".aidlc", "tools", viaDispatcher ? "aidlc.ts" : "aidlc-orchestrate.ts"].join("/")}`;
    const form = (verb: string) => `${start}${viaDispatcher && routedOrchestrate ? " engine orchestrate" : ""} ${verb}`;
    // Where the verb stands among the command's words: the attempt id goes
    // right after it (rewrite), ahead of any word of the person's.
    let verbWord = cursor;
    if (args[0] === "engine" && args[1] === "orchestrate") {
      args = args.slice(2);
      verbWord += 2;
    }
    // The `--resume` shorthand gains a `next` word the command does not have.
    const firstArgWord = verbWord - (args[0] === "--resume" ? 1 : 0);
    if (args[0] === "--resume") args = ["next", "--resume", ...args.slice(1)];
    // The orchestrator's own reading says which tokens are its launcher
    // options, in front of the verb and after it, so a word of the person's
    // that looks like one stays theirs and the claim hashes the line the
    // engine hashes (readOrchestratorLauncherOptions).
    const launcher = readOrchestratorLauncherOptions(args);
    verbWord += launcher.verbAt;
    const options = new Set(launcher.taken);
    // An attempt id is this adapter's to add. Copilot shows the agent each
    // command as rewritten, so the agent copies the flag into later calls;
    // refusing those looped, the agent re-adding it on every retry (#2495).
    // Before a call runs, a copied flag and its id are dropped from the
    // command, and a claimed call gets its own id, as on any other call. The
    // copied id never reaches the engine.
    const copiedWords: number[] = [];
    if (launcher.dangling !== undefined && args[launcher.dangling] === ATTEMPT_FLAG) {
      if (target !== "guard-tool-call") return { status: "unsupported" };
      copiedWords.push(firstArgWord + launcher.dangling);
    }
    if (launcher.dangling !== undefined && args[launcher.dangling] === "--project-dir") {
      return { status: "unsupported", reason: PROJECT_DIR_EMPTY };
    }
    const normalized: string[] = [];
    let attemptId = safeAttemptId(copilot.tool_use_id);
    for (let i = 0; i < args.length; i++) {
      if (target === "guard-tool-call" && i === launcher.dangling && args[i] === ATTEMPT_FLAG) continue;
      if (args[i] === ATTEMPT_FLAG && options.has(i)) {
        const carried = args[++i];
        if (target === "guard-tool-call") {
          copiedWords.push(firstArgWord + i - 1, firstArgWord + i);
          continue;
        }
        if (!safeAttemptId(carried) || (attemptId && attemptId !== carried)) return { status: "unsupported" };
        attemptId = carried;
        continue;
      }
      if (args[i] === "--project-dir" && !options.has(i) && !args.slice(0, i).includes("--")) {
        // Among the person's words the folder stays theirs for the claim, but
        // the dispatcher may still take a folder there (its own boundary), so a
        // folder that is another project is refused as on any other spelling.
        try {
          if (normalizeDriveLetter(realpathSync(resolve(projectDir, terminalPath(args[i + 1] ?? "")))) !== normalizeDriveLetter(realpathSync(projectDir))) return { status: "foreign" };
        } catch {
          // No such folder: a word of theirs, nothing to run in.
        }
      }
      if (args[i] !== "--project-dir" || !options.has(i)) { normalized.push(args[i]); continue; }
      const routed = args[++i];
      // Either drive spelling names this project: VS Code hooks see `c:\`,
      // its terminal `C:\`. Only the comparison folds; projectDir is unchanged.
      try { if (normalizeDriveLetter(realpathSync(resolve(projectDir, terminalPath(routed)))) !== normalizeDriveLetter(realpathSync(projectDir))) return { status: "foreign" }; }
      catch { return { status: "unsupported", reason: PROJECT_DIR_MISSING }; }
    }
    // The command as typed without the copied words, each taken with the
    // space in front of it, so every other word, the person's quoted ones
    // too, stays as the agent typed it. With an id, AI-DLC's own flag goes in
    // at `at`, a place in the command as typed.
    const respelled = (at: number, addedAttemptId?: string): string => {
      let body = parsed.body;
      for (const word of [...copiedWords].sort((a, b) => b - a)) {
        const from = parsed.ends[word - 1];
        const to = parsed.ends[word];
        body = body.slice(0, from) + body.slice(to);
        if (to <= at) at -= to - from;
      }
      const added = addedAttemptId === undefined ? "" : ` ${ATTEMPT_FLAG} ${addedAttemptId}`;
      return `${lead}${body.slice(0, at)}${added}${body.slice(at)}${parsed.redirect ? ` ${parsed.redirect}` : ""}`;
    };
    const uncopied = copiedWords.length > 0 ? { uncopied: respelled(parsed.body.length) } : {};
    const commandKind = normalized[0];
    if (!(["next", "continue", "report", "park"] as string[]).includes(commandKind)) {
      if (!routedOrchestrate && engineNamedDoctor(normalized)) return { status: "terminal", ...uncopied };
      const routeArgv = routedOrchestrate ? ["engine", "orchestrate", ...normalized] : normalized;
      return ownProjectRoute(routeArgv, viaDispatcher ? undefined : "aidlc-orchestrate.ts")
        ? { status: "terminal", ...uncopied }
        : { status: "unrelated", ...uncopied };
    }
    const subArgs = normalized.slice(1);
    // A receipt can start with `-`, so the agent may mark it with `--`, as the
    // engine reads it (handleContinue). The claim still hashes the line as
    // typed, the line the engine hashes.
    const marked = commandKind === "continue" && subArgs[0] === "--";
    const receiptArgs = marked ? subArgs.slice(1) : subArgs;
    // Read-only next returns a terminal print before workflow inspection and
    // touches no engine marker on other harnesses. Claiming it here advanced
    // engine_sequence, so Stop demanded a fresh bare next after a query (#1258).
    if (commandKind === "next" && isReadOnlyNextArgv(subArgs)) {
      // `next config set` changes a setting, as `engine config set` does.
      const vouched = !(subArgs[0] === "config" && subArgs[1] === "set") && argumentsStayInProject(subArgs);
      return { status: vouched ? "terminal" : "unrelated", ...uncopied };
    }
    // A bare `continue` (the receipt lost) is claimed too: the engine answers it
    // as `next`, as it does on every harness, instead of a shell-shape refusal.
    if (commandKind === "continue" && receiptArgs.length > 1) {
      return { status: "unsupported", reason: `\`continue\` takes only the receipt from the last step, so this did not run. Run \`${form("next")}\` to get the current step again.` };
    }
    // --person-asked (the person asked to stop) is the one park option.
    const other = commandKind === "park" ? subArgs.find((arg) => arg !== "--person-asked") : undefined;
    if (commandKind === "park" && (other !== undefined || subArgs.length > 1)) {
      const extra = other !== undefined && /^[A-Za-z0-9_.:=+-]+$/.test(other) ? `, and this one has \`${other}\`` : "";
      return { status: "unsupported", reason: `\`park\` takes no options but \`--person-asked\`${extra}, so it did not run. Run \`${form("park")} --person-asked\` when the person asked to stop, or \`${form("park")}\`.` };
    }
    const digest = createHash("sha256").update(JSON.stringify([commandKind, ...subArgs])).digest("hex");
    // `next --request <id>` naming a `next` the hooks-off stop kept runs that
    // command, so whether the prompt stays is judged by it. The claim's resume
    // and jump hints stay the line's own: the kept command may belong to other
    // work, which the engine switches to before running anything, and a hint
    // read from it would retire this work's waiting resume choice.
    const runs = commandKind === "next" ? keptRestartRun(projectDir, subArgs)?.args ?? subArgs : subArgs;
    const flagValue = (name: string): string => subArgs[subArgs.lastIndexOf(name) + 1] ?? "";
    // A flag the engine's reading of this line takes, never a word of the
    // person's or another flag's value (readNextTokens).
    const taken = commandKind === "next" ? new Set(nextLineFlags(subArgs).map((flag) => flag.token)) : new Set<string>();
    const nextTakes = (flag: string): boolean => taken.has(flag);
    const reportResult = flagValue("--result");
    const skipRecovery = reportResult === "skipped" && subArgs.length === 6 && subArgs[0] === "--stage" && subArgs[2] === "--result" && subArgs[4] === "--reason" && flagValue("--reason") === "stage is SKIP in the approved workflow plan";
    return {
      status: "recognized",
      // `next --skip` and `next --add` change the stages the person reviews,
      // `next knowledge onboard|sync` runs the project's extractor, and
      // `next plugin sync|select|build` changes host plugins. A path outside
      // the project is never vouched for.
      keepsPrompt: (commandKind === "next" && (hasFlag(runs, "--skip") || hasFlag(runs, "--add") ||
        (runs[0] === "knowledge" && ["onboard", "sync"].includes(runs[1] ?? "")) ||
        (runs[0] === "plugin" && ["sync", "select", "build"].includes(runs[1] ?? "")))) ||
        !argumentsStayInProject(runs),
      // On a `next` line right after the verb, ahead of the person's words,
      // where the engine reads it; behind them it would be one of their words.
      // On a `continue` marked with `--` it goes there too: behind the mark
      // the engine would not take it. The other lines carry no words of
      // theirs, so it goes at the end.
      rewrite: (selectedAttemptId) =>
        respelled(commandKind === "next" || marked ? parsed.ends[verbWord] : parsed.body.length, selectedAttemptId),
      ...uncopied,
      claim: {
        sessionId,
        ...(attemptId ? { attemptId } : {}),
        commandKind: commandKind as CopilotCommandClaim["commandKind"],
        commandSha256: digest,
        ...(commandKind === "continue" && receiptArgs.length === 1 ? { continueToken: receiptArgs[0] } : {}),
        ...(commandKind === "next" && nextTakes("--resume") ? { resumeRequest: true } : {}),
        ...(commandKind === "next" && (nextTakes("--stage") || nextTakes("--phase")) ? { jumpRequest: true } : {}),
        ...(commandKind === "next" && nextTakes("--new-intent") ? { startFreshRequest: true } : {}),
        ...(commandKind === "next" && subArgs.length === 0 ? { plainNext: true } : {}),
        ...(commandKind === "report" && skipRecovery ? { skipRecovery: true, reportStage: flagValue("--stage") } : {}),
      },
    };
  }

  function capturedDirective(): CopilotDirectiveMetadata | null {
    const result = copilot.tool_result ?? copilot.toolResult;
    const response = copilot.tool_response ?? copilot.toolResponse;
    let text: unknown;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      const fields = result as Record<string, unknown>;
      if ((fields.result_type ?? fields.resultType) !== "success") return null;
      text = fields.text_result_for_llm ?? fields.textResultForLlm;
    } else if (typeof response === "string") {
      text = response;
    } else if (response && typeof response === "object" && !Array.isArray(response)) {
      const fields = response as Record<string, unknown>;
      if (fields.success === false || fields.tool_success === false) return null;
      text = fields.text_result_for_llm ?? fields.textResultForLlm ?? fields.text ?? fields.content ?? fields.output ?? fields.value;
    }
    if (typeof text !== "string" || Buffer.byteLength(text) > 128 * 1024) return null;
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length > 2 || lines.slice(1).some((line) => !/^<shellId:\s*[^>]*completed with exit code 0>$/.test(line.trim()))) return null;
    try {
      const value = JSON.parse(lines[0]?.trim() ?? "") as Record<string, unknown>;
      const kinds = new Set(["load-steering", "run-stage", "ask", "print", "error", "done", "parked", "notice", "dispatch-subagent", "invoke-swarm", "present-gate"]);
      if (!kinds.has(String(value.kind))) return null;
      const directive: CopilotDirectiveMetadata = {
        kind: value.kind as CopilotDirectiveMetadata["kind"],
        ...(typeof value.stage === "string" && /^[a-z][a-z0-9-]*$/.test(value.stage) ? { stage: value.stage } : {}),
        ...(value.kind === "error" && typeof value.message === "string"
          ? { message: boundDirectiveMessage(value.message) }
          : {}),
        ...(typeof value.unit === "string" && Buffer.byteLength(value.unit) <= 4 * 1024 ? { unit: value.unit } : {}),
        ...(Number.isInteger(value.part) ? { part: value.part as number } : {}),
        ...(Number.isInteger(value.parts) ? { parts: value.parts as number } : {}),
        ...(typeof value.receipt === "string" && Buffer.byteLength(value.receipt) <= 16 * 1024 ? { continueToken: value.receipt } : {}),
        ...(value.kind === "done" && value.workflow_continues === true ? { workflowContinues: true } : {}),
        resultSha256: createHash("sha256").update(lines[0] ?? "", "utf-8").digest("hex"),
      };
      if (directive.kind === "load-steering" && (!directive.stage || !directive.part || !directive.parts || directive.part > directive.parts || !directive.continueToken)) return null;
      if (directive.kind === "run-stage" && !directive.stage) return null;
      if (directive.kind === "error" && directive.message === undefined) return null;
      return directive;
    } catch { return null; }
  }

  function currentState(): string | null {
    const path = stateFilePath(projectDir);
    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  }

  // Re-key Copilot file-tool inputs (`path`/`file_path`/`filePath`, plus VS
  // Code's `files` lists) to the core hooks' `file_path` contract.
  //
  // The adapter is the trust boundary between the host and core hooks. Paths
  // outside the project are treated as absent: the tool call still fails open,
  // but no absolute host path crosses into audit, sensor, or guard hooks.
  const PROJECT_ROOT_LEXICAL = resolve(projectDir);
  const PROJECT_ROOT = (() => {
    try {
      return realpathSync(PROJECT_ROOT_LEXICAL);
    } catch {
      return null;
    }
  })();

  function confinedPath(raw: string): string | null {
    if (!PROJECT_ROOT) return null;
    const normalized = normalizeExtendedLengthPath(raw);
    const candidate = isAbsolute(normalized) ? resolve(normalized) : resolve(PROJECT_ROOT_LEXICAL, normalized);
    const missingSegments: string[] = [];
    let cursor = candidate;
    let canonical: string | null = null;

    // Existing targets are resolved directly. For a prospective write, walk
    // to the nearest existing entry, resolve it, then append only the missing
    // lexical suffix. lstat detects broken links so they fail closed instead
    // of being mistaken for an ordinary missing path.
    while (true) {
      let exists = false;
      try {
        lstatSync(cursor);
        exists = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return null;
      }

      if (exists) {
        try {
          canonical = resolve(realpathSync(cursor), ...missingSegments);
        } catch {
          return null;
        }
        break;
      }

      const parent = dirname(cursor);
      if (parent === cursor) return null;
      missingSegments.unshift(basename(cursor));
      cursor = parent;
    }

    const rel = relative(PROJECT_ROOT, canonical);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return canonical;
  }

  type MutationTarget = {
    filePath: string;
    toolName: "Write" | "Edit";
  };

  function applyPatchTargets(
    toolInput: Record<string, unknown>,
  ): Array<{ path: string; toolName: "Write" | "Edit" }> {
    const patch = [toolInput.input, toolInput.patchText, toolInput.patch, toolInput.command]
      .find((value): value is string => typeof value === "string" && value.length > 0) ?? "";
    return patchTargets(patch)
      .filter((target) => target.path.length > 0)
      .map(({ kind, path }) => ({ path, toolName: kind === "Add" || kind === "Move" ? "Write" : "Edit" }));
  }

  function filePathsOf(toolInput: Record<string, unknown> | undefined): string[] {
    if (!toolInput) return [];
    const rawPaths: string[] = [];
    const add = (value: unknown): void => {
      if (typeof value === "string" && value.length > 0) {
        rawPaths.push(value);
        return;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const item = value as Record<string, unknown>;
      add(item.path);
      add(item.file_path);
      add(item.filePath);
    };
    add(toolInput.path);
    add(toolInput.file_path);
    add(toolInput.filePath);
    // The Copilot runtime's grep takes `paths`: one folder, or a list of them.
    add(toolInput.paths);
    for (const key of ["files", "filePaths", "paths", "replacements"] as const) {
      const values = toolInput[key];
      if (Array.isArray(values)) {
        for (const value of values) add(value);
      }
    }
    return [...new Set(rawPaths.map(confinedPath).filter((p): p is string => p !== null))];
  }

  function mutationTargetsOf(
    toolInput: Record<string, unknown> | undefined,
    defaultToolName: "Write" | "Edit",
    parsePatchEnvelope = false,
  ): MutationTarget[] {
    if (!toolInput) return [];
    const rawTargets = parsePatchEnvelope
      ? applyPatchTargets(toolInput)
      : filePathsOf(toolInput).map((path) => ({
          path,
          toolName: defaultToolName,
        }));
    const targets = new Map<string, MutationTarget>();
    for (const rawTarget of rawTargets) {
      const filePath = parsePatchEnvelope
        ? confinedPath(rawTarget.path)
        : rawTarget.path;
      if (!filePath) continue;
      const existing = targets.get(filePath);
      if (!existing || (existing.toolName === "Edit" && rawTarget.toolName === "Write")) {
        targets.set(filePath, { filePath, toolName: rawTarget.toolName });
      }
    }
    return [...targets.values()];
  }

  function withoutPathFields(toolInput: Record<string, unknown>): Record<string, unknown> {
    const {
      path: _path,
      file_path: _filePath,
      filePath: _camelFilePath,
      files: _files,
      filePaths: _filePaths,
      paths: _paths,
      replacements: _replacements,
      ...rest
    } = toolInput;
    return rest;
  }

  // --- Active-subagent ledger (difference #2) ---------------------------------
  //
  // Copilot names a subagent in three ways, and activeSubagentCandidates reads
  // them in this order. A CLI subagent with no identity fields runs under its
  // own session, which the entry records as childSessionId when its brief is
  // spent there. A CLI subagent whose events carry agent_id and parent_agent_id
  // is self-named: matched by its own session, never guessed for a call that
  // names no agent. The older guesses stay for hosts that send neither: VS
  // Code's correlated host session_id, and the CLI's exactly-one-active
  // toolu_* fallback. Every entry is namespaced by host session plus subagent
  // id; ambiguity always fails open rather than mis-attributing a reviewer.
  // One project key for the ledger, its lock, and the brief record. VS Code
  // hooks spell the drive c:\ where its terminal spells C:\ (#811).
  const PROJECT_KEY = createHash("sha256").update(normalizeDriveLetter(projectDir)).digest("hex").slice(0, 16);
  const LEDGER = join(
    tmpdir(),
    `aidlc-copilot-subagents-${PROJECT_KEY}.json`,
  );
  const LEDGER_LOCK = `${LEDGER}.lock`;
  const LEDGER_LOCK_OWNER = join(LEDGER_LOCK, "owner.json");
  const LEDGER_LOCK_STALE_MS = 30_000;

  interface LedgerEntry {
    hostSessionId: string;
    subagentId: string;
    name: string;
    hostCorrelated: boolean;
    ts: number;
    // The session a CLI subagent's own calls arrive under (#2582). SubagentStart
    // names only the parent chat; the subagent's first prompt, its brief, is the
    // first event under its own session, so the id is bound when that brief is
    // spent.
    childSessionId?: string;
    // The host names this subagent on each of its own events (Copilot CLI
    // 1.0.98 sends agent_id, agent_type and parent_agent_id, the subagent's
    // calls under its own session = agent_id). Such an entry is never a guess
    // for a call that names no agent: that call is the conductor's, and
    // reading it as the subagent's refused the conductor's own next and report
    // until the entry lapsed (#2450).
    selfNamed?: boolean;
  }

  interface LedgerLockOwner {
    pid: number;
    acquiredAt: number;
    token: string;
  }

  class LedgerMutationError extends Error {
    constructor(readonly operation: string, readonly code: string) {
      super(`Copilot subagent ledger ${operation} failed (${code})`);
    }
  }

  function ledgerFailure(operation: string, error: unknown): LedgerMutationError {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const known = ["EACCES", "EPERM", "EBUSY", "ENOENT", "EEXIST", "ENOTEMPTY",
      "ENOSPC", "EROFS", "EINVAL", "EIO", "EMFILE", "ENFILE", "EXDEV"];
    return new LedgerMutationError(operation, code && known.includes(code) ? code : "IO_ERROR");
  }

  function readLedgerLockOwner(): LedgerLockOwner | null {
    try {
      const parsed = JSON.parse(readFileSync(LEDGER_LOCK_OWNER, "utf-8")) as unknown;
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        typeof (parsed as LedgerLockOwner).pid !== "number" ||
        typeof (parsed as LedgerLockOwner).acquiredAt !== "number" ||
        typeof (parsed as LedgerLockOwner).token !== "string"
      ) {
        return null;
      }
      return parsed as LedgerLockOwner;
    } catch {
      return null;
    }
  }

  function reclaimStaleLedgerLock(): boolean {
    try {
      const owner = readLedgerLockOwner();
      const acquiredAt = owner?.acquiredAt ?? statSync(LEDGER_LOCK).mtimeMs;
      if (Date.now() - acquiredAt < LEDGER_LOCK_STALE_MS) return false;
      rmSync(LEDGER_LOCK, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  function acquireLedgerLock(): string | null {
    let permissionFailure: LedgerMutationError | undefined;
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        mkdirSync(LEDGER_LOCK);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          if (reclaimStaleLedgerLock()) continue;
        } else if (process.platform === "win32" && code === "EPERM") {
          // Windows may keep a removed directory pending until its last handle
          // closes. Retry only mkdir within the existing contention budget;
          // permission denial grants no ownership and must not trigger reaping.
          permissionFailure ??= ledgerFailure("lock", error);
        } else {
          throw ledgerFailure("lock", error);
        }
        Bun.sleepSync(10);
        continue;
      }
      const owner: LedgerLockOwner = {
        pid: process.pid,
        acquiredAt: Date.now(),
        token: randomUUID(),
      };
      try {
        writeFileSync(LEDGER_LOCK_OWNER, JSON.stringify(owner), "utf-8");
        return owner.token;
      } catch (error) {
        // The newly created directory is ours, unless a successor has
        // already installed a different ownership receipt.
        const currentOwner = readLedgerLockOwner();
        if (!currentOwner || currentOwner.token === owner.token) {
          try { rmSync(LEDGER_LOCK, { recursive: true, force: true }); } catch { /* report the original failure */ }
        }
        throw ledgerFailure("owner-write", error);
      }
    }
    // A persistent permission failure remains EPERM, not a generic timeout or
    // successful no-op. A successful retry still required exclusive mkdir.
    if (permissionFailure) throw permissionFailure;
    return null;
  }

  function releaseLedgerLock(token: string, strict = false): void {
    try {
      if (readLedgerLockOwner()?.token !== token) {
        if (strict) throw new LedgerMutationError("release", "OWNER_CHANGED");
        return;
      }
      rmSync(LEDGER_LOCK, { recursive: true, force: true });
    } catch (error) {
      if (strict) throw error instanceof LedgerMutationError ? error : ledgerFailure("release", error);
      // Read-only identity lookup remains advisory.
    }
  }

  function readLedgerText(): string | null {
    try {
      return readFileSync(LEDGER, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw ledgerFailure("read", error);
    }
  }

  function readLedgerUnlocked(raw = readLedgerText(), strict = false): LedgerEntry[] {
    try {
      const parsed = JSON.parse(raw ?? "[]") as unknown;
      if (!Array.isArray(parsed)) throw new LedgerMutationError("read", "INVALID_LEDGER");
      const cutoff = Date.now() - 30 * 60 * 1000;
      const validEntry = (entry: unknown): entry is LedgerEntry => {
        if (typeof entry !== "object" || entry === null) return false;
        const value = entry as Partial<LedgerEntry>;
        return typeof value.hostSessionId === "string" &&
          typeof value.subagentId === "string" &&
          typeof value.name === "string" &&
          typeof value.hostCorrelated === "boolean" &&
          typeof value.ts === "number" &&
          (value.childSessionId === undefined || typeof value.childSessionId === "string") &&
          (value.selfNamed === undefined || typeof value.selfNamed === "boolean");
      };
      if (strict && parsed.some(entry => !validEntry(entry))) throw new LedgerMutationError("read", "INVALID_LEDGER");
      return parsed.filter(
        (entry): entry is LedgerEntry =>
          validEntry(entry) &&
          entry.ts >= cutoff,
      );
    } catch (error) {
      if (strict) throw error instanceof LedgerMutationError ? error : new LedgerMutationError("read", "INVALID_LEDGER");
      return [];
    }
  }

  function writeLedgerUnlocked(entries: LedgerEntry[], token: string, expected: string | null): void {
    const temp = `${LEDGER}.${token}.tmp`;
    try {
      try { writeFileSync(temp, JSON.stringify(entries), "utf-8"); }
      catch (error) { throw ledgerFailure("write", error); }
      // Never publish an old snapshot over a successor's identity state.
      if (readLedgerLockOwner()?.token !== token) throw new LedgerMutationError("commit", "OWNER_CHANGED");
      if (readLedgerText() !== expected) throw new LedgerMutationError("commit", "STATE_CHANGED");
      try { renameSync(temp, LEDGER); }
      catch (error) { throw ledgerFailure("commit", error); }
    } finally {
      try {
        rmSync(temp, { force: true });
      } catch {
        // rename already consumed the temp file in the normal path
      }
    }
  }

  function readLedger(): LedgerEntry[] {
    let lockToken: string | null = null;
    try {
      lockToken = acquireLedgerLock();
      if (!lockToken) return [];
      return readLedgerUnlocked();
    } catch {
      return [];
    } finally {
      if (lockToken) releaseLedgerLock(lockToken);
    }
  }

  function updateLedger(update: (entries: LedgerEntry[]) => void): boolean {
    let lockToken: string | null = null;
    let committed = false;
    let failure: LedgerMutationError | undefined;
    try {
      lockToken = acquireLedgerLock();
      if (!lockToken) throw new LedgerMutationError("lock", "LOCK_TIMEOUT");
      const before = readLedgerText();
      const entries = readLedgerUnlocked(before, true);
      update(entries);
      writeLedgerUnlocked(entries, lockToken, before);
      committed = true;
    } catch (error) {
      failure = error instanceof LedgerMutationError ? error : ledgerFailure("update", error);
    } finally {
      if (lockToken) {
        try { releaseLedgerLock(lockToken, true); }
        catch (error) { failure ??= error instanceof LedgerMutationError ? error : ledgerFailure("release", error); }
      }
    }
    if (!failure) return true;
    // Only fixed operation/error labels and commit status: no identities,
    // ledger contents, filesystem paths, or raw exception messages.
    process.stderr.write(`Copilot subagent ledger transaction failed: ${JSON.stringify({
      operation: failure.operation, code: failure.code, committed,
    })}\n`);
    return false;
  }

  function activeSubagentCandidates(): LedgerEntry[] {
    const entries = readLedger();
    const bound = sessionId
      ? entries.filter((entry) => entry.childSessionId === sessionId || (entry.selfNamed && entry.subagentId === sessionId))
      : [];
    if (bound.length > 0) return bound;
    const guessable = entries.filter((entry) => !entry.selfNamed);
    return sessionId.startsWith("toolu_")
      ? guessable.filter((entry) => !entry.hostCorrelated)
      : guessable.filter(
          (entry) => entry.hostCorrelated && entry.hostSessionId === sessionId,
        );
  }

  function activeSubagentType(): string | null {
    if (copilot.agent_type) return copilot.agent_type;
    const candidates = activeSubagentCandidates();
    return candidates.length === 1 ? candidates[0].name : null;
  }

  function delegatedAgentType(): string | null {
    if (copilot.agent_type) return copilot.agent_type;
    const candidates = activeSubagentCandidates();
    if (candidates.length === 1) return candidates[0].name;
    return candidates.length > 1 ? "aidlc-delegated-agent" : null;
  }

  // --- Subagent briefings (difference #8) --------------------------------------
  //
  // VS Code starts a runSubagent subagent through the same request path as a
  // chat message, so the briefing the agent wrote fires UserPromptSubmit as
  // `prompt`, under the PARENT chat's session id, right after SubagentStart.
  // Nothing else in that payload tells it apart from typing. The dispatch's
  // PreToolUse carries the same text in tool_input.prompt, so the dispatch
  // records its digests here and record-human-turn drops a prompt that matches
  // one: the agent briefing a subagent is not the person speaking. A match
  // spends that launch's record, and only a prompt in the chat that launched
  // the subagent can spend it; a record lapses with the subagent ledger's
  // window. The CLI sends a task launch's brief as the first prompt of the
  // subagent's own session, an id the launch cannot know, so that record names
  // no chat and its brief spends it from whichever session it arrives in.
  // Only digests are kept, never the text. The record is named for the user as
  // well as the project: Linux shares one /tmp between users.
  const BRIEFING_USER = (() => {
    if (typeof process.getuid === "function") return `u${process.getuid()}`;
    try {
      return createHash("sha256").update(userInfo().username).digest("hex").slice(0, 8);
    } catch {
      return "user";
    }
  })();
  const BRIEFINGS = join(tmpdir(), `aidlc-copilot-briefings-${BRIEFING_USER}-${PROJECT_KEY}.json`);
  const BRIEFING_TTL_MS = 30 * 60 * 1000;
  const BRIEFING_LIMIT = 64;
  // VS Code sends the brief about 300 ms after SubagentStart.
  const JUST_STARTED_MS = 5_000;
  const BRIEFING_BUSY = "AI-DLC was busy and did not start this subagent. Retry the same call.";

  // One record per dispatch: the brief as delivered and as first written, and
  // the chat whose prompt carries it, when the host sends it there.
  interface BriefingEntry {
    digests: string[];
    ts: number;
    session?: string;
    // The dispatched agent, so a CLI brief spent in a new session names the
    // ledger entry that session belongs to.
    agent?: string;
  }

  function briefingDigest(text: string): string {
    return createHash("sha256").update(text.replace(/\r\n?/g, "\n").trim(), "utf-8").digest("hex");
  }

  // A writer (not `strict`) reads a missing record or one that does not parse
  // as empty and replaces it. A reader (`strict`) throws for both: every
  // launch writes the record before its subagent starts and a spend never
  // removes the file, so a reader cannot tell what a missing record held.
  // Any other read failure throws.
  function liveBriefings(strict: boolean): BriefingEntry[] {
    let raw: string;
    try {
      raw = readFileSync(BRIEFINGS, "utf-8");
    } catch (error) {
      if (!strict && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("not a record list");
    } catch (error) {
      if (strict) throw error;
      return [];
    }
    const cutoff = Date.now() - BRIEFING_TTL_MS;
    return parsed.filter((entry): entry is BriefingEntry =>
      typeof entry === "object" && entry !== null &&
      Array.isArray((entry as BriefingEntry).digests) &&
      (entry as BriefingEntry).digests.every((digest) => typeof digest === "string") &&
      typeof (entry as BriefingEntry).ts === "number" &&
      ((entry as BriefingEntry).session === undefined || typeof (entry as BriefingEntry).session === "string") &&
      ((entry as BriefingEntry).agent === undefined || typeof (entry as BriefingEntry).agent === "string") &&
      (entry as BriefingEntry).ts >= cutoff);
  }

  // A read-modify-write under the ledger lock, so a reader never races a
  // writer's rename (Windows refuses to replace a file another process has
  // open). `read` says whether the record was read; `committed` whether a
  // change, when there was one, was written.
  function transactBriefings<T>(
    update: (entries: BriefingEntry[]) => { value: T; changed: boolean },
    strict: boolean,
  ): { locked: boolean; read: boolean; committed: boolean; value?: T } {
    let token: string | null = null;
    try {
      token = acquireLedgerLock();
    } catch {
      token = null;
    }
    if (!token) return { locked: false, read: false, committed: false };
    try {
      let entries: BriefingEntry[];
      try {
        entries = liveBriefings(strict);
      } catch {
        return { locked: true, read: false, committed: false };
      }
      const { value, changed } = update(entries);
      if (!changed) return { locked: true, read: true, committed: true, value };
      const temp = `${BRIEFINGS}.${token}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(entries.slice(-BRIEFING_LIMIT)), "utf-8");
        if (readLedgerLockOwner()?.token !== token) return { locked: true, read: true, committed: false, value };
        renameSync(temp, BRIEFINGS);
        return { locked: true, read: true, committed: true, value };
      } catch {
        return { locked: true, read: true, committed: false, value };
      } finally {
        try { rmSync(temp, { force: true }); } catch { /* rename consumed it */ }
      }
    } finally {
      releaseLedgerLock(token);
    }
  }

  // A transient write failure is retried; a lock that stays busy is not.
  function recordBriefings(prompts: unknown[], chat: string, agent: string): boolean {
    const digests = [...new Set(
      prompts
        .filter((prompt): prompt is string => typeof prompt === "string" && prompt.trim().length > 0)
        .map(briefingDigest),
    )];
    if (digests.length === 0) return true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = transactBriefings((entries) => {
        entries.push({ digests, ts: Date.now(), ...(chat ? { session: chat } : {}), ...(agent ? { agent } : {}) });
        return { value: true, changed: true };
      }, false);
      if (result.committed) return true;
      if (!result.locked) return false;
      Bun.sleepSync(20);
    }
    return false;
  }

  // "briefing" spends the matching launch's record; "unknown" means the
  // record could not be read even under the lock. A VS Code launch from
  // another chat never matches: its brief arrives under that chat's session.
  // The record spent is kept in spentBriefing for the caller. When the prompt
  // matched none, briefDueHere says whether a launch from this chat still waits
  // for a brief that comes into it: only VS Code's runSubagent records name the
  // chat. Null when the record was not read.
  let spentBriefing: BriefingEntry | null = null;
  let briefDueHere: boolean | null = null;
  function checkBriefing(prompt: unknown): "briefing" | "not-briefing" | "unknown" {
    if (typeof prompt !== "string" || prompt.trim().length === 0) return "not-briefing";
    const digest = briefingDigest(prompt);
    const matches = (entry: BriefingEntry): boolean =>
      entry.digests.includes(digest) && (!entry.session || !sessionId || entry.session === sessionId);
    const dueHere = (entries: BriefingEntry[]): boolean =>
      Boolean(sessionId) && entries.some((entry) => entry.session === sessionId);
    const spent = transactBriefings((entries) => {
      const index = entries.findIndex(matches);
      if (index >= 0) spentBriefing = entries.splice(index, 1)[0];
      else briefDueHere = dueHere(entries);
      return { value: index >= 0, changed: index >= 0 };
    }, true);
    if (spent.read) return spent.value ? "briefing" : "not-briefing";
    // The lock stayed busy or the read failed under it: one plain read.
    try {
      const entries = liveBriefings(true);
      if (entries.some(matches)) return "briefing";
      briefDueHere = dueHere(entries);
      return "not-briefing";
    } catch {
      return "unknown";
    }
  }

  // A CLI brief spent from a session other than the chat that dispatched it
  // arrived in the subagent's own session (#2582): bind that session to the
  // oldest waiting entry for the dispatched agent, so its calls are its own and
  // its SubagentStop (whose agent_id is that session) clears it. Two waiting
  // entries for one agent are interchangeable for attribution.
  function bindSubagentSession(spent: BriefingEntry | null): void {
    if (!spent || spent.session || !spent.agent || !sessionId || sessionId.startsWith("toolu_")) return;
    const agent = spent.agent;
    updateLedger((entries) => {
      if (entries.some((entry) => entry.childSessionId === sessionId)) return;
      const waiting = entries
        .filter((entry) => !entry.hostCorrelated && !entry.childSessionId && entry.name === agent && entry.hostSessionId !== sessionId)
        .sort((a, b) => a.ts - b.ts)[0];
      if (waiting) waiting.childSessionId = sessionId;
    });
  }

  // The subagent that started in this chat within the last few seconds, if any.
  function justStartedSubagent(): LedgerEntry | null {
    if (!sessionId) return null;
    const read = (): LedgerEntry[] => readLedgerUnlocked(readLedgerText());
    let entries: LedgerEntry[] | null = null;
    let token: string | null = null;
    try {
      token = acquireLedgerLock();
      if (token) entries = read();
    } catch {
      entries = null;
    } finally {
      if (token) releaseLedgerLock(token);
    }
    if (entries === null) {
      try { entries = read(); } catch { entries = []; }
    }
    const now = Date.now();
    return entries
      .filter((entry) => entry.hostSessionId === sessionId && now - entry.ts >= 0 && now - entry.ts <= JUST_STARTED_MS)
      .sort((a, b) => b.ts - a.ts)[0] ?? null;
  }

  // The advisory row for a prompt right after a subagent start that matched no
  // recorded brief: it tells a maintainer the host's brief text changed (or
  // the record was unreadable). The prompt is not counted; it is never a
  // HUMAN_TURN.
  function noteUnmatchedPrompt(agent: string, recordRead: boolean): void {
    try {
      if (!existsSync(stateFilePath(projectDir))) return;
      appendSubagentPromptUnmatched(projectDir, {
        session: sessionId,
        agent,
        recordRead,
      });
    } catch {
      // Advisory only.
    }
  }

  // The Stop note record (difference #11): the digest of the last block reason
  // sent to a chat, beside that chat's other per-session files. Only the digest
  // is kept, never the text.
  function stopNotePath(chat: string): string {
    const valid = validSessionId(chat);
    return valid ? join(sessionsDir(projectDir), `${valid}.copilot-stop-note`) : "";
  }

  function compactionStampPath(): string {
    return join(sessionsDir(projectDir), "copilot-compacted");
  }

  function spendCompactionStamp(): boolean {
    const path = compactionStampPath();
    if (!existsSync(path)) return false;
    try {
      rmSync(path, { force: true });
    } catch {}
    return true;
  }

  function inSubagentSession(): boolean {
    if (explicitSubagentId) return true;
    if (!sessionId) return false;
    return readLedger().some((entry) =>
      entry.childSessionId === sessionId || (entry.selfNamed && entry.subagentId === sessionId)
    );
  }

  // Without a record the note, when it comes back, counts as the person's.
  function armStopNote(chat: string, reason: string): void {
    const path = stopNotePath(chat);
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, briefingDigest(reason), "utf-8");
    } catch {
      // The Stop goes out as it is.
    }
  }

  // Whether `prompt` is the note this chat's last Stop sent. Every prompt in the
  // chat spends the record, matched or not, but Copilot's notice (difference
  // #12), which is read before it. A record that cannot be read, or cannot be
  // spent, is no match: the prompt is the person's.
  function spendStopNote(chat: string, prompt: unknown): boolean {
    const path = stopNotePath(chat);
    if (!path) return false;
    let recorded: string;
    try {
      recorded = readFileSync(path, "utf-8").trim();
    } catch {
      return false;
    }
    let spent = false;
    try {
      rmSync(path, { force: true });
      spent = true;
    } catch {
      try {
        writeFileSync(path, "", "utf-8");
        spent = true;
      } catch {
        // Neither: the digest stays, so it must not count now either.
      }
    }
    return spent && recorded.length > 0 && typeof prompt === "string" && prompt.trim().length > 0 &&
      recorded === briefingDigest(prompt);
  }

  // --- Targets ----------------------------------------------------------------

  switch (target) {
    case "session-start": {
      reconcilePriorSession();
      // A chat that starts or resumes has no delegation still running from
      // before, so an entry left under it (a chat that ended mid-delegation
      // sends no SubagentStop) is dropped. Other chats' entries stay; two chats
      // can run in one project at once.
      if (sessionId && readLedger().some((entry) => entry.hostSessionId === sessionId)) {
        updateLedger((entries) => {
          for (let i = entries.length - 1; i >= 0; i--) {
            if (entries[i].hostSessionId === sessionId) entries.splice(i, 1);
          }
        });
      }
      // Copilot delivers source "new" for a fresh session (live-captured);
      // the core hook's emission map knows startup|clear|resume|compact —
      // forward "new" as "startup" so SESSION_STARTED and the per-session
      // intent stamp (P8 rebind) fire. Other values pass through (resume is
      // shared vocabulary).
      const rawSource = copilot.source ?? "startup";
      const fwd = JSON.stringify({
        hook_event_name: "SessionStart",
        source: rawSource === "new" ? "startup" : rawSource,
        ...(coreSessionId ? { session_id: coreSessionId } : {}),
      });
      const r = runCore("aidlc-session-start.ts", fwd);
      spendCompactionStamp();
      // The heartbeat doctor's "have not run in this project yet" warning
      // waits for (the manifest's notRunYet).
      recordPreWorkflowHeartbeat(projectDir, "session-start");
      if (r.stdout) {
        try {
          const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
          const additionalContext = parsed.additionalContext;
          process.stdout.write(`${JSON.stringify({
            ...parsed,
            ...(typeof additionalContext === "string"
              ? {
                  hookSpecificOutput: {
                    hookEventName: "SessionStart",
                    additionalContext,
                  },
                }
              : {}),
          })}\n`);
        } catch {
          process.stdout.write(r.stdout);
        }
      }
      return 0;
    }

    case "record-human-turn": {
      const delivered = copilot.prompt ?? copilot.user_prompt ?? copilot.message ?? "";
      // Copilot's notice that a command ended (difference #12), or the note this
      // chat's last Stop sent, handed back by Copilot (difference #11): the
      // host's turn, so the core hook keeps nothing of the person's, and the
      // human sequence stays where it is. The notice is read first and spends
      // nothing, so the note's echo after it is still the host's.
      const hostTurn = (typeof delivered === "string" ? hostTemplateOrigin(delivered, COPILOT_HOST_TEMPLATES) : null) ??
        (spendStopNote(coreSessionId, delivered)
          ? { kind: "host" as const, reason: "copilot stop hook reason", source: "record" as const }
          : null);
      if (hostTurn) {
        runCore(
          "aidlc-record-human-turn.ts",
          JSON.stringify({
            hook_event_name: "UserPromptSubmit",
            session_id: coreSessionId,
            prompt: delivered,
            origin: hostTurn,
          }),
        );
        return 0;
      }
      // A skill the person invoked by its slash name is read as their own line
      // (copilotSkillInvocationLine) before anything else looks at the prompt.
      const prompt = copilotSkillInvocationLine(delivered, projectDir);
      // A subagent's briefing is the agent speaking (difference #8): no
      // HUMAN_TURN, no kept words, no answer, no typed switch, no human
      // sequence. A different prompt typed while the subagent runs still
      // counts, in VS Code once the first few seconds after its start have
      // passed. The CLI never sends a brief into the launching chat, so its
      // launch records name no chat and a prompt there counts at once.
      const brief = checkBriefing(prompt);
      if (brief === "briefing") {
        bindSubagentSession(spentBriefing);
        return 0;
      }
      const started = briefDueHere === false ? null : justStartedSubagent();
      if (started) {
        // A subagent has just started in this chat and this prompt matched
        // none of its recorded briefs: VS Code changed the brief's text, or
        // the record could not be read. It is almost certainly that subagent's
        // brief, so it is not counted. A message the person typed in those few
        // seconds is asked for again.
        noteUnmatchedPrompt(started.name, brief === "not-briefing");
        return 0;
      }
      // Forward even before workflow state exists: the core hook records typed
      // switches first and self-gates its HUMAN_TURN ledger write on state.
      runCore(
        "aidlc-record-human-turn.ts",
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          ...(coreSessionId ? { session_id: coreSessionId } : {}),
          prompt,
        }),
      );
      if (sessionId) {
        const sequenceWorkflow = enterHookWorkflow(projectDir, sessionId);
        try {
          const statePath = stateFilePath(projectDir);
          if (!hookStandsOutside(sequenceWorkflow) && existsSync(statePath)) {
            recordCopilotHumanSequence(projectDir, readFileSync(statePath, "utf-8"), sessionId);
          }
        } catch { /* bounded coordination remains best effort */ } finally {
          sequenceWorkflow.restore();
        }
      }
      return 0;
    }

    case "guard-tool-call": {
      // ONE registration serves all matcher-free PreToolUse controls. Every
      // subagent launch first receives the exact active-stage rule bundle,
      // handed back in the host's own input shape (difference #7).
      if (
        NATIVE_QUESTION_PICKERS.has(rawToolName) &&
        selectedWorkflowIsRunning()
      ) {
        process.stdout.write(denyJson(
          "Render this AI-DLC question as numbered prose in chat per question-rendering.md, then end the turn and wait for the user's next chat message. Native picker answers do not fire UserPromptSubmit, so they cannot record the trusted HUMAN_TURN required for answer and approval logging.",
        ));
        return 0;
      }

      if (toolName.toLowerCase() === "agent") {
        // The AI-DLC agent a launch names: agent_type (the CLI's task tool),
        // agentName (VS Code's runSubagent), or the Claude-shaped fields. The
        // core hooks read it from subagent_type, so it is added for them and
        // removed again from the input handed back to the host.
        const native = nativeToolInput ?? {};
        const dispatchTarget = [
          native.subagent_type,
          native.agent_type,
          native.agent,
          native.role,
          native.agentName,
        ].find(
          (value): value is string =>
            typeof value === "string" && value.trim().length > 0,
        )?.trim().toLowerCase() ?? "";
        const addedTarget = dispatchTarget !== "" && native.subagent_type !== dispatchTarget;
        const coreInput = addedTarget ? { ...native, subagent_type: dispatchTarget } : native;
        const hostInput = (updated: Record<string, unknown>): Record<string, unknown> => {
          if (!addedTarget) return updated;
          const { subagent_type: _target, ...rest } = updated;
          return "subagent_type" in native ? { ...rest, subagent_type: native.subagent_type } : rest;
        };
        const dispatch = runCoreWithStderr(
          "aidlc-deliver-stage-rules.ts",
          (() => {
            try {
              return JSON.stringify({ ...(JSON.parse(canonicalInput) as Record<string, unknown>), tool_name: "Agent", tool_input: coreInput });
            } catch {
              return JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: coreInput, ...(coreSessionId ? { session_id: coreSessionId } : {}) });
            }
          })(),
        );
        if (dispatch.code === 2) {
          process.stdout.write(denyJson(dispatch.stderr));
          return 0;
        }
        let dispatchInput = coreInput;
        let rewritten = false;
        if (dispatch.stdout) {
          try {
            const updated = (
              JSON.parse(dispatch.stdout) as {
                hookSpecificOutput?: { updatedInput?: Record<string, unknown> };
              }
            ).hookSpecificOutput?.updatedInput;
            if (updated) {
              dispatchInput = updated;
              rewritten = true;
            }
          } catch {
            // Malformed advisory output does not disable plan enforcement.
          }
        }
        const planApproval = await runGuard(
          "aidlc-plan-approval-guard.ts",
          JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: "Agent",
            tool_input: {
              ...dispatchInput,
              subagent_type: dispatchTarget,
            },
            ...(coreSessionId ? { session_id: coreSessionId } : {}),
          }),
        );
        if (planApproval.code === 2) {
          process.stdout.write(denyJson(planApproval.stderr));
          return 0;
        }
        const delivered = hostInput(dispatchInput);
        // The subagent's first message is the brief as delivered (difference #8),
        // in this chat only for VS Code's runSubagent.
        if (!recordBriefings([delivered.prompt, native.prompt], rawToolName === "runSubagent" ? sessionId : "", dispatchTarget)) {
          process.stdout.write(denyJson(BRIEFING_BUSY));
          return 0;
        }
        if (rewritten) {
          process.stdout.write(`${JSON.stringify({
            modifiedArgs: delivered,
            hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: delivered },
          })}\n`);
        }
        return 0;
      }

      // Shell calls run the state-transition guard first, then reviewer-scope.
      // Either block converts to the deny JSON (difference #4).
      if (toolName === "Bash") {
        // The chats of one VS Code window share its processes, and an AI-DLC
        // command finds its chat by the nearest of them on record, which the
        // chat-start hook writes. A shell call is the last moment Copilot
        // names the chat the command belongs to, so a chat's call puts it there
        // unless the record already names it; a CLI helper's own session and a
        // per-call id are no chat to put.
        if (coreSessionId && !inSubagentSession()) {
          try {
            writeChatUnlessNamed(projectDir, coreSessionId, writeSessionPidAncestry);
          } catch {
            // The record stays as it was; the call goes on either way.
          }
        }
        // Layer 3: a call under `.aidlc/bin/` is the launcher alone, from the
        // project folder, the shipped file, outside a Windows terminal, naming
        // a route; anything else is refused before any dialog with the plain
        // command, so the person is never asked about a call that cannot run.
        const typedAlone = typedLauncher && shellWords(typedCommand.replace(/ +2>&1 *$/, "")) !== null;
        if (runsUnderBin(typedCommand) && !typedAlone) {
          process.stdout.write(denyJson(binCallReason(typedCommand)));
          return 0;
        }
        if (typedLauncher) {
          const plain = String(nativeToolInput?.command ?? "");
          const words = shellWords(plain.replace(/ +2>&1 *$/, "")) ?? [];
          const argv = ["engine", ...words.slice(ENGINE_PREFIX.split(" ").length)];
          const reason = windowsTerminal
            ? `\`${LAUNCHER_PATH}\` does not run in this terminal, so this did not run. Run \`${plain}\` instead.`
            : !launcherReady()
              ? `\`${LAUNCHER_PATH}\` is not the file AI-DLC installed, so this did not run. Run \`${plain}\` instead.`
              : routePolicyFor(withoutProjectDirFlag(argv)) === null && argv.length > 1 && !argv[1].startsWith("-")
                ? `\`${plain}\` is not an AI-DLC command, so this did not run. Run \`${ENGINE_PREFIX} --help\` for the list.`
                : null;
          if (reason) {
            process.stdout.write(denyJson(reason));
            return 0;
          }
        }
        const command = orchestrationCommand();
        if (command.status === "foreign") {
          process.stdout.write(denyJson("This AI-DLC command targets a different physical project. Run it from that project's own Copilot session."));
          return 0;
        }
        const guard = await runGuard(
          "aidlc-state-transition-guard.ts",
          withAgentType(canonicalInput, delegatedAgentType()),
        );
        if (guard.code === 2) {
          process.stdout.write(denyJson(guard.stderr));
          return 0;
        }
        const scope = await runGuard(
          "aidlc-reviewer-scope.ts",
          withAgentType(canonicalInput),
        );
        if (scope.code === 2) {
          process.stdout.write(denyJson(scope.stderr));
          return 0;
        }
        const freeze = await runGuard(
          "aidlc-review-freeze.ts",
          canonicalInput,
        );
        if (freeze.code === 2) {
          process.stdout.write(denyJson(freeze.stderr));
          return 0;
        }
        const planApproval = await runGuard(
          "aidlc-plan-approval-guard.ts",
          withShellReading(canonicalInput),
        );
        if (planApproval.code === 2) {
          process.stdout.write(denyJson(planApproval.stderr));
          return 0;
        }
        if (command.status === "unsupported") {
          process.stdout.write(denyJson(command.reason ?? "Use one simple direct, source-dispatcher, or compiled AI-DLC command without chaining, substitution, or redirection other than one terminal `2>&1`."));
          return 0;
        }
        // A guard that crashed still fails open, but AI-DLC then does not vouch
        // for the call: the host's own approval applies. A workflow command is
        // vouched once its coordination claim succeeds or the check stands
        // aside for it, and no call without a host session is vouched for.
        const typed = typeof nativeToolInput?.command === "string" ? nativeToolInput.command : "";
        const bare = typed.slice(projectCdLead(typed).length);
        const vouched = sessionId !== "" &&
            [guard, scope, freeze, planApproval].every((r) => r.code === 0) &&
            plainInEveryShell(bare) &&
            !(shellWords(bare)?.[0] === "aidlc" && projectSuppliesLauncher());
        const allow = VSCODE_SHELL_TOOLS.has(rawToolName) && vouched ? ALLOW_DECISION : null;
        // On the CLI, outside a Windows terminal, the same vouched commands go
        // out in the launcher's spelling, which the skill's rule allows.
        const cliLauncher = !VSCODE_SHELL_TOOLS.has(rawToolName) && !windowsTerminal && vouched && launcherReady();
        // A command passed on unclaimed still runs without a copied attempt id.
        const passOn = (decision: typeof allow, uncopied: string | undefined, route = false): number => {
          const base = uncopied ?? (typeof nativeToolInput?.command === "string" ? nativeToolInput.command : undefined);
          const launched = route && cliLauncher && base !== undefined ? launchedWithVoucher(toLauncher(base)) : null;
          const finalCommand = launched ?? (uncopied !== undefined || typedLauncher ? base : undefined);
          const modifiedArgs = finalCommand === undefined ? null : { ...(nativeToolInput ?? {}), command: finalCommand };
          if (decision || modifiedArgs) {
            process.stdout.write(`${JSON.stringify({ ...(modifiedArgs ? { modifiedArgs } : {}), hookSpecificOutput: {
              hookEventName: "PreToolUse",
              ...(decision ?? {}),
              ...(modifiedArgs ? { updatedInput: modifiedArgs } : {}),
            } })}\n`);
          }
          return 0;
        };
        if (command.status === "terminal") return passOn(allow, command.uncopied, true);
        if (command.status === "unrelated") return passOn(null, command.uncopied);
        if (command.status === "recognized") {
          if (!sessionId) return passOn(null, command.uncopied);
          // When this check cannot find or trust its own record, it stands aside
          // instead of refusing. A refusal could only send the agent back to a
          // fresh `next`, which re-issues the same step, and a record the hook
          // and the terminal disagree about (a path spelled two ways, a deleted
          // or damaged marker, a state that moved) refuses that `continue` again:
          // a loop with no way out (#1411). Untracked, the command reaches the
          // engine, which answers from its own view of disk: the next part when
          // its record matches, the current step when it does not. One audit row
          // records the pass. In VS Code a routine command keeps its allow there
          // too: the click would only pause a step the engine answers from disk.
          const standAside = (reason: string): number => {
            appendCoordinationStoodAside(projectDir, {
              session: sessionId,
              command: command.claim.commandKind,
              reason,
            });
            return passOn(command.keepsPrompt ? null : allow, command.uncopied, !command.keepsPrompt);
          };
          let claimed: ReturnType<typeof claimCopilotCommand>;
          try { claimed = claimCopilotCommand(projectDir, currentState(), command.claim); }
          catch (error) {
            if (error instanceof Error && error.name === "ActiveDirectiveLockContendedError") {
              process.stdout.write(denyJson("AI-DLC coordination is busy and no claim was committed. Retry this exact command and the same continuation token, when present."));
              return 0;
            }
            return standAside("the coordination record could not be read");
          }
          if (!claimed.allowed && claimed.reason === "recovery") {
            return standAside("no coordination record for this project and intent matched the command");
          }
          if (!claimed.allowed && claimed.reason === "state") {
            return standAside("the workflow state changed after the coordination record was written");
          }
          if (!claimed.allowed) {
            // Each of these names a step the agent can take that works: another
            // chat owns the step, this call reuses another call's id, or this
            // exact call is already pending.
            const reason = claimed.reason === "resume"
              ? "The workflow is waiting for its resume choice. Run `next --resume` to pick it up in this chat; a bare `next` stays refused until then."
              : claimed.reason === "attempt"
                ? "This call carries the id of another pending AI-DLC call, so it did not run. Run a fresh `next` in this session."
              : claimed.reason === "foreign"
                ? "This continuation belongs to another Copilot session. Run a fresh `next` in this session to take ownership; do not execute the owner's current token."
                : "An equivalent `continue` is already pending for this cursor. Retry after that invocation settles, or run a fresh `next` in this session; this duplicate did not replace it.";
            process.stdout.write(denyJson(reason));
            return 0;
          }
          const respelled = command.rewrite(claimed.attemptId);
          const launchedClaim = !command.keepsPrompt && cliLauncher ? launchedWithVoucher(toLauncher(respelled)) : null;
          const modifiedArgs = { ...(nativeToolInput ?? {}), command: launchedClaim ?? respelled };
          process.stdout.write(`${JSON.stringify({ modifiedArgs, hookSpecificOutput: {
            hookEventName: "PreToolUse",
            ...(command.keepsPrompt ? {} : allow ?? {}),
            updatedInput: modifiedArgs,
          } })}\n`);
        }
        return 0;
      }
      // The full read/edit sweep surface the core matcher enforces on Claude
      // (Read|Edit|Write plus LS/Glob/Grep — the sibling-sweep evasions).
      if (["Write", "Edit", "Read", "LS", "Glob", "Grep"].includes(toolName)) {
        const ti = nativeToolInput ?? {};
        const filePaths = filePathsOf(nativeToolInput);
        const mutationTargets =
          toolName === "Write" || toolName === "Edit"
            ? mutationTargetsOf(nativeToolInput, toolName, isApplyPatch)
            : [];
        // Path-shaped tools re-key `path` → `file_path`; the search tools
        // (LS/Glob/Grep) keep their native fields, which the core matcher
        // reads directly (path/pattern/glob), one check per search root.
        const toolCalls: Array<{
          toolName: string;
          toolInput: Record<string, unknown>;
        }> =
          toolName === "LS" || toolName === "Glob" || toolName === "Grep"
            ? (filePaths.length > 0 ? filePaths : [undefined]).map((searchRoot) => ({
                toolName,
                toolInput: (() => {
                  const searchInput: Record<string, unknown> = {
                    ...withoutPathFields(ti),
                    ...(searchRoot ? { path: searchRoot } : {}),
                  };
                  if (
                    toolName === "Glob" &&
                    (rawToolName === "file_search" || rawToolName === "fileSearch") &&
                    typeof searchInput.query === "string"
                  ) {
                    const { query, ...rest } = searchInput;
                    return { ...rest, pattern: query };
                  }
                  return searchInput;
                })(),
              }))
            : toolName === "Write" || toolName === "Edit"
              ? mutationTargets.map((target) => ({
                  toolName: target.toolName,
                  toolInput: { file_path: target.filePath },
                }))
              : filePaths.map((filePath) => ({
                  toolName,
                  toolInput: { file_path: filePath },
                }));
        for (const call of toolCalls) {
          if (Object.keys(call.toolInput).length === 0) continue;
          const agentType = activeSubagentType();
          const fwd = JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: call.toolName,
            tool_input: call.toolInput,
            ...(agentType ? { agent_type: agentType } : {}),
          });
          const r = await runGuard("aidlc-reviewer-scope.ts", fwd);
          if (r.code === 2) {
            process.stdout.write(denyJson(r.stderr));
            return 0;
          }
        }
        for (const call of toolCalls) {
          if (call.toolName === "Write" || call.toolName === "Edit") {
            const freeze = await runGuard(
              "aidlc-review-freeze.ts",
              JSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: call.toolName,
                tool_input: call.toolInput,
              }),
            );
            if (freeze.code === 2) {
              process.stdout.write(denyJson(freeze.stderr));
              return 0;
            }
            const planApproval = await runGuard(
              "aidlc-plan-approval-guard.ts",
              JSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: call.toolName,
                tool_input: call.toolInput,
                ...(coreSessionId ? { session_id: coreSessionId } : {}),
              }),
            );
            if (planApproval.code === 2) {
              process.stdout.write(denyJson(planApproval.stderr));
              return 0;
            }
          }
        }
      }
      return 0;
    }

    case "post-tool": {
      // Matcher-free registration: self-filter on tool_name (the IDE ignores
      // matchers — difference in the wiring header). Advisory targets only.
      if (!inSubagentSession() && spendCompactionStamp()) {
        const context = renderedContext(
          runCore("aidlc-session-start.ts", JSON.stringify({
            hook_event_name: "SessionStart",
            source: "compact",
            ...(coreSessionId ? { session_id: coreSessionId } : {}),
          })).stdout,
        );
        if (context) process.stdout.write(`${JSON.stringify({ additionalContext: context })}\n`);
      }
      if (toolName === "Write" || toolName === "Edit") {
        for (
          const target of mutationTargetsOf(
            nativeToolInput,
            toolName,
            isApplyPatch,
          )
        ) {
          const fwd = JSON.stringify({
            hook_event_name: "PostToolUse",
            tool_name: target.toolName,
            tool_input: { file_path: target.filePath },
          });
          runCore("aidlc-write-audit-log.ts", fwd);
          // A target that is gone (a patch deleted or moved it) leaves a sensor nothing to read.
          if (existsSync(target.filePath)) runCore("aidlc-run-sensors.ts", fwd);
        }
        return 0;
      }
      if (toolName === "Bash") {
        // The shell tool with tool_input.command — the core hook's exact
        // contract (canonicalized name for the IDE's run_in_terminal).
        runCore("aidlc-rebuild-stage-graph.ts", canonicalInput);
        const command = orchestrationCommand();
        if (command.status === "recognized" && sessionId) {
          try {
            // Copilot hands a long shell call back while the command still runs,
            // with no step in it yet: the settle then leaves the claim to the
            // engine's own answer.
            settleCopilotCommand(projectDir, currentState(), command.claim, capturedDirective());
          } catch {
            // A settle that throws leaves the claim as it was, for the chat's
            // next claim to replace.
          }
        }
        if (sessionId) {
          try { settleCopilotIntentBoundary(projectDir, sessionId); } catch { /* bounded marker evidence */ }
        }
      }
      return 0;
    }

    case "validate-state": {
      // PreCompact: the core hook reads no stdin fields — self-contained.
      runCore("aidlc-validate-state.ts", input);
      try {
        mkdirSync(dirname(compactionStampPath()), { recursive: true });
        writeFileSync(compactionStampPath(), `${Date.now()}\n`, "utf-8");
      } catch {}
      return 0;
    }

    case "subagent-start": {
      if (subagentName) {
        const hostCorrelated = explicitSubagentId.length > 0;
        const ledgerSubagentId =
          explicitSubagentId || `cli-${process.pid}-${Date.now()}`;
        const entry: LedgerEntry = {
          hostSessionId: sessionId,
          subagentId: ledgerSubagentId,
          name: subagentName,
          hostCorrelated,
          ts: Date.now(),
          ...(hostCorrelated && typeof copilot.parent_agent_id === "string" && copilot.parent_agent_id ? { selfNamed: true } : {}),
        };
        // The subagent's id beside the chat's session is the one fact the engine
        // cannot learn by itself: noted once, a payload or shell carrying the
        // subagent's id resolves to the chat that started it.
        if (hostCorrelated && coreSessionId) noteHelperSession(projectDir, coreSessionId, explicitSubagentId);
        const updated = updateLedger((entries) => {
          if (hostCorrelated) {
            const existing = entries.findIndex(
              (candidate) =>
                candidate.hostSessionId === sessionId &&
                candidate.subagentId === ledgerSubagentId,
            );
            if (existing >= 0) {
              entries[existing] = entry;
              return;
            }
          }
          entries.push(entry);
        });
        if (!updated) return 1;
      }
      return 0;
    }

    case "log-subagent": {
      // SubagentStop carries agent_name (+ display name); the core hook reads
      // agent_type/agent_id. Pop the ledger entry, then forward.
      if (subagentName) {
        const updated = updateLedger((entries) => {
          let idx = -1;
          if (explicitSubagentId) {
            // VS Code's correlated id, or the CLI subagent's own session
            // (#2582: the CLI's SubagentStop names it as agent_id).
            idx = entries.findIndex(
              (entry) =>
                (entry.hostCorrelated &&
                  entry.hostSessionId === sessionId &&
                  entry.subagentId === explicitSubagentId) ||
                entry.childSessionId === explicitSubagentId,
            );
          }
          // A CLI start whose brief was never matched is still this chat's
          // entry for that agent; one not bound to another live subagent goes
          // first.
          if (idx < 0) {
            const ownEntry = (entry: LedgerEntry, unboundOnly: boolean): boolean =>
              !entry.hostCorrelated &&
              entry.hostSessionId === sessionId &&
              entry.name === subagentName &&
              (!unboundOnly || !entry.childSessionId);
            for (const unboundOnly of [true, false]) {
              for (let i = entries.length - 1; i >= 0 && idx < 0; i--) {
                if (ownEntry(entries[i], unboundOnly)) idx = i;
              }
            }
          }
          if (idx >= 0) entries.splice(idx, 1);
        });
        if (!updated) return 1;
      }
      runCore(
        "aidlc-log-subagent.ts",
        JSON.stringify({
          hook_event_name: "SubagentStop",
          ...(coreSessionId ? { session_id: coreSessionId } : {}),
          agent_type: subagentName || "unknown",
          agent_id: subagentId,
        }),
      );
      return 0;
    }

    case "continue-workflow": {
      // Emit both host dialects: CLI reads the top-level Claude fields; VS Code
      // reads the same decision under hookSpecificOutput.
      let forwarded = input;
      try {
        const payload = JSON.parse(input) as Record<string, unknown>;
        delete payload.transcript_path;
        delete payload.transcriptPath;
        if (sessionId) payload.session_id = sessionId;
        forwarded = JSON.stringify(payload);
      } catch { /* malformed Stop remains core-owned */ }
      const r = runCore("aidlc-continue-workflow.ts", forwarded);
      if (r.stdout) {
        try {
          const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
          const decision = parsed.decision;
          const reason = parsed.reason;
          // Recorded before the block goes out: Copilot sends it back at once.
          if (decision === "block" && typeof reason === "string" && reason.trim()) armStopNote(coreSessionId, reason);
          process.stdout.write(`${JSON.stringify({
            ...parsed,
            ...(typeof decision === "string"
              ? {
                  hookSpecificOutput: {
                    hookEventName: "Stop",
                    decision,
                    ...(typeof reason === "string" ? { reason } : {}),
                  },
                }
              : {}),
          })}\n`);
        } catch {
          process.stdout.write(r.stdout);
        }
      }
      return r.code;
    }

    default:
      return 0;
  }

  // Inject the correlated agent identity into a verbatim payload when the
  // ledger resolves one (Bash path — the file-tool path builds its own fwd).
  function withAgentType(
    raw: string,
    resolvedAgentType: string | null = activeSubagentType(),
  ): string {
    const agentType = resolvedAgentType;
    if (!agentType) return raw;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      parsed.agent_type = agentType;
      return JSON.stringify(parsed);
    } catch {
      return raw;
    }
  }

  // --- SESSION_ENDED reconcile-at-next-start (codex D-4 pattern) --------------
  // The shared Copilot manifest omits unsupported SessionEnd (difference #6).
  // The heartbeat file names the last live session; a session-start that finds
  // a DIFFERENT prior session emits inferred SESSION_ENDED through the
  // byte-shared core hook.
  function reconcilePriorSession(): void {
    // Only meaningful once the workspace shell exists (the aidlc/ root ships
    // with the install and is scaffolded on first /aidlc).
    if (!existsSync(join(projectDir, "aidlc"))) return;
    try {
      if (existsSync(heartbeatFile)) {
        const prior = JSON.parse(readFileSync(heartbeatFile, "utf-8")) as {
          session_id?: string;
          ts?: string;
        };
        // "unknown" is the heartbeat's placeholder for a session without an id;
        // it names no session, so there is no end to attribute.
        if (prior.session_id && prior.session_id !== "unknown" && prior.session_id !== sessionId) {
          const reason =
            `inferred - the shared Copilot hook manifest omits unsupported ` +
            `SessionEnd; reconciled at next ` +
            `SessionStart. Prior session ${prior.session_id} last seen ${prior.ts ?? "unknown"}.`;
          runCore("aidlc-session-end.ts", JSON.stringify({ reason, session_id: prior.session_id }));
        }
      }
      mkdirSync(dirname(heartbeatFile), { recursive: true });
      writeFileSync(
        heartbeatFile,
        JSON.stringify({ session_id: coreSessionId || "unknown", ts: new Date().toISOString() }),
        "utf-8",
      );
    } catch {
      // reconcile is observability — never block the session start
    }
  }
}

if (import.meta.main) {
  process.exit(await run(process.argv[2] ?? "", await readHookInput(), process.argv.slice(3)));
}
