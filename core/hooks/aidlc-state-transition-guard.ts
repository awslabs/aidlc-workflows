// PreToolUse hook: protect harness runtime records, and keep a helper agent's
// lifecycle and routing commands with the main session.
//
// The orchestration engine owns stage pinning, evidence checks, idempotency,
// and transition selection. A direct call of a stage-status verb is refused by
// the state tool itself (ENGINE_OWNED_STATE_TRANSITIONS), whatever spelling ran
// it, so this hook does not read the command for it. Read-only state queries
// and specialized recovery/configuration verbs remain available.

import {
  hookStandsOutside,
  enterHookWorkflow,
  type ClaudeCodeHookInput,
  decideFence,
  delegatedAgentOf,
  ENGINE_OWNED_STATE_TRANSITIONS,
  guardStandAsideSpeaks,
  guardStoodAsideLine,
  isClaudeCodeHookInput,
  parseArgs,
  parseWorkspaceCommand,
  recordGuardBlockedRow,
  recordGuardStoodAside,
  resolveProjectDirFromHook,
  TESTING_POSTURE_SUBCOMMANDS,
  validSessionId,
  writeGuardStoodAside,
} from "../tools/aidlc-lib.ts";
import { withoutBunLaunchOptions } from "../tools/aidlc-runtime-paths.ts";
import { LAUNCHER_GLOBAL_FLAGS } from "../tools/aidlc-command.ts";
import { refuseRuntimeIntegrityViolation } from "./runtime-integrity.ts";
import { powerShellCommandWords } from "./review-freeze-command.ts";

export const DELEGATED_STATE_MUTATIONS = new Set([
  ...ENGINE_OWNED_STATE_TRANSITIONS,
  "set-skeleton-stance",
  "set-construction-iteration",
  "set-construction-checkpoints",
  "set-construction-execution",
  "set-construction-verification-command",
  "unit",
  "set-unit-ownership",
  "set-unit-gate-rhythm",
  "acknowledge-compaction",
  "reuse-artifact",
  "practices-event",
  "practices-promote",
  "fork",
  "merge",
  "unpark",
]);

// The authored engine scripts a delegated agent may not use to change stage
// status or routing, record an authority-bearing receipt, or apply the
// person's choice, and their verbs (state's are DELEGATED_STATE_MUTATIONS, the
// utility's DELEGATED_UTILITY_VERBS). The kiro-ide row, whose calls carry no
// agent identity, builds each persona's shell deny from delegateAdmittedVerbs
// below, filtered by these refusals.
const DELEGATED_ORCHESTRATE_VERBS = ["next", "continue", "report", "park"];
const DELEGATED_JUMP_VERBS = ["execute", "reopen"];
// Team Unit coordination: claims, publication, the merge pin, the human merge
// gate, and landing; and the lead's sign-off setting, the lead's own word as
// the approval rhythm's setter is (DELEGATED_STATE_MUTATIONS). merge-status and
// status are reads.
const DELEGATED_UNIT_VERBS = ["adopt", "claim", "release", "participate", "publish", "pin", "gate", "land", "lead-sign-off"];
// Bolt and swarm lifecycle, the Construction autonomy grant, merge holds, and
// checkpoint decisions; the referee's prepare and finalize, and the person's
// requests recorded by allow-change and take-over, belong to the conductor. Its check records
// nothing and is admitted (DELEGATE_ADMITTED_VERBS).
const DELEGATED_BOLT_VERBS = [
  "start",
  "complete",
  "fail",
  "abort",
  "set-autonomy",
  "checkpoint",
  "swarm-checkpoint",
  "dispatch-event",
  "hold-merge",
  "release-merge",
];
const DELEGATED_SWARM_VERBS = ["prepare", "finalize", "allow-change", "take-over"];
// Question, review and pipeline-link receipts; answers is a read.
const DELEGATED_LOG_VERBS = ["decision", "answer", "review", "link"];
const DELEGATED_LEARNINGS_VERBS = ["persist"];
const DELEGATED_RUNTIME_VERBS = ["fragment-fork", "fragment-merge"];
// The Code Generation boundary and the plan-approval fingerprint.
const DELEGATED_TESTING_POSTURE_VERBS = ["begin", "fingerprint"];
// Purging a Bolt's parked work deletes its only retained copy; the other
// worktree verbs are reads or pipeline-deploy's work
// (DELEGATE_ROLE_ADMITTED_VERBS).
const DELEGATED_WORKTREE_VERBS = ["purge"];
// The audit counterpart of state fork and merge: Bolt start and completion
// run them, and the referee's merge-back owns the AUDIT_MERGED receipt.
const DELEGATED_AUDIT_VERBS = ["fork", "merge"];
const DELEGATED_SCRIPT_VERBS: Readonly<Record<string, readonly string[]>> = {
  "aidlc-orchestrate.ts": DELEGATED_ORCHESTRATE_VERBS,
  "aidlc-jump.ts": DELEGATED_JUMP_VERBS,
  "aidlc-unit.ts": DELEGATED_UNIT_VERBS,
  "aidlc-bolt.ts": DELEGATED_BOLT_VERBS,
  "aidlc-swarm.ts": DELEGATED_SWARM_VERBS,
  "aidlc-log.ts": DELEGATED_LOG_VERBS,
  "aidlc-learnings.ts": DELEGATED_LEARNINGS_VERBS,
  "aidlc-runtime.ts": DELEGATED_RUNTIME_VERBS,
  "aidlc-testing-posture.ts": DELEGATED_TESTING_POSTURE_VERBS,
  "aidlc-worktree.ts": DELEGATED_WORKTREE_VERBS,
  "aidlc-audit.ts": DELEGATED_AUDIT_VERBS.map((verb) => `audit-${verb}`),
  "aidlc-plugin.ts": ["sync"],
};
// Scripts no delegated agent runs at all: machine-config writes the person's
// machine-wide settings, and no persona is given any of its commands.
const DELEGATED_WHOLE_SCRIPTS = ["aidlc-machine-config.ts"];
export const DELEGATED_LIFECYCLE_SCRIPTS: readonly string[] = [
  "aidlc-state.ts",
  "aidlc-utility.ts",
  ...Object.keys(DELEGATED_SCRIPT_VERBS),
];

// What every delegated agent may run, by script and verb: reads, and the work
// a persona is dispatched to do (CodeKB snapshot and publish for reverse
// engineering, sensor fire to rerun the author's check, testing-posture brief,
// swarm check to run the tests the person approved in a Unit's worktree,
// and document-input with its onboarding forms, which Intent Capture and
// Requirements Analysis require when a project runs them as a subagent).
// DELEGATE_ROLE_ADMITTED_VERBS adds what only one persona is dispatched to do.
// The kiro-ide row, whose calls carry no agent
// identity, excludes only these from each persona's deny, and only where the
// refusals above do not refuse them; a verb not listed here (a new one, or a
// writer no persona is given, such as knowledge sync or runtime compile)
// stays denied there. `select-plugins` is admitted as its bare query only.
// The refusals above stay what the guard enforces where a call names its agent.
export const DELEGATE_ADMITTED_VERBS: Readonly<Record<string, readonly string[]>> = {
  "aidlc-utility.ts": [
    "help", "version", "now", "status", "detect", "project-description", "codekb-path", "codekb-scope-diff",
    "codekb-snapshot", "codekb-publish", "plugin-list", "plugin-validate", "config-get", "config-list",
    "resolve-env-scope", "scope-table", "stage-table", "select-plugins", "document-input",
  ],
  "aidlc-state.ts": ["get", "count", "resume", "lookup"],
  "aidlc-orchestrate.ts": ["wait", "team-board"],
  "aidlc-jump.ts": ["resolve"],
  "aidlc-unit.ts": ["merge-status", "status"],
  "aidlc-log.ts": ["answers"],
  "aidlc-learnings.ts": ["surface"],
  "aidlc-runtime.ts": ["read", "summary"],
  "aidlc-testing-posture.ts": ["resolve", "render", "verify", "reply", "brief"],
  "aidlc-swarm.ts": ["check"],
  "aidlc-worktree.ts": ["list", "verify", "info"],
  "aidlc-audit.ts": ["history"],
  "aidlc-plugin.ts": ["list"],
  "aidlc-graph.ts": [
    "artifacts", "producers", "consumers", "topo", "cycles", "scope", "validate-scope", "validate-grid", "ars",
    "export",
  ],
  "aidlc-sensor.ts": ["list", "describe", "fire"],
  "aidlc-validate.ts": ["outputs"],
  "aidlc-review-brief.ts": ["review", "context", "summary"],
  "aidlc-attest.ts": ["resolve"],
  "aidlc-knowledge.ts": ["list", "show"],
};

// The work only one persona is dispatched to do, by persona: the Bolt worktree
// create, merge and discard, and restore on the person's request, belong to
// pipeline-deploy (agents/aidlc-pipeline-deploy-agent.md, Worktree Branch
// Lifecycle; its branching-strategies.md). The kiro-ide row excludes these
// from that persona's deny only; the refusals above do not read this table.
export const DELEGATE_ROLE_ADMITTED_VERBS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  "aidlc-pipeline-deploy-agent": { "aidlc-worktree.ts": ["create", "merge", "discard", "restore"] },
};

export function delegateAdmittedVerbs(agent: string): Readonly<Record<string, readonly string[]>> {
  const own = DELEGATE_ROLE_ADMITTED_VERBS[agent] ?? {};
  const files = [...new Set([...Object.keys(DELEGATE_ADMITTED_VERBS), ...Object.keys(own)])];
  return Object.fromEntries(
    files.map((file) => [file, [...new Set([...(DELEGATE_ADMITTED_VERBS[file] ?? []), ...(own[file] ?? [])])]]),
  );
}

// Bare, these print the current selection instead of changing it.
const SELECTION_QUERIES = ["select-plugins"];
const DELEGATED_UTILITY_VERBS = [
  "scope-change",
  "scope-save",
  "config-change",
  "recompose",
  "intent-create",
  "state-init",
  "space-create",
  "reclassify",
  "select-plugins",
  "plugin-sync",
  "upgrade",
  "claim",
  "release",
  "participate",
  "set-status",
];

// The same rule through the `aidlc` dispatcher (script or native binary,
// optionally under the engine/system namespace): top-level routing groups, and
// lifecycle verbs per noun. `state` takes DELEGATED_STATE_MUTATIONS and `init`
// and `set-status`, its routes to the utility's state-init and set-status. The workspace nouns' switch, create
// and archive forms are read separately (workspaceMutation).
const DELEGATED_DISPATCHER_GROUPS = [
  ...DELEGATED_ORCHESTRATE_VERBS,
  "--resume",
  "--scope",
  "--claim",
  "--release",
  "scope-change",
  "scope-save",
  "config-change",
  "compose",
  "recompose",
  "init",
];
const DELEGATED_DISPATCHER_VERBS: Readonly<Record<string, readonly string[]>> = {
  scope: ["change", "save"],
  orchestrate: DELEGATED_ORCHESTRATE_VERBS,
  intent: ["create"],
  jump: DELEGATED_JUMP_VERBS,
  config: ["set", "global"],
  workspace: ["reclassify"],
  plugin: ["select", "sync"],
  unit: DELEGATED_UNIT_VERBS,
  bolt: DELEGATED_BOLT_VERBS,
  swarm: DELEGATED_SWARM_VERBS,
  log: DELEGATED_LOG_VERBS,
  learnings: DELEGATED_LEARNINGS_VERBS,
  runtime: DELEGATED_RUNTIME_VERBS,
  "testing-posture": DELEGATED_TESTING_POSTURE_VERBS,
  worktree: DELEGATED_WORKTREE_VERBS,
  audit: DELEGATED_AUDIT_VERBS,
};

const isOneOf = (list: readonly string[], word: string): boolean => list.includes(word);

function maskQuotedCommandSeparators(command: string): string {
  const chars = [...command];
  for (let i = 0; i < chars.length; i++) {
    const quote = chars[i];
    if (quote !== "'" && quote !== '"' && quote !== "`") continue;
    let end = i + 1;
    let escaped = false;
    for (; end < chars.length; end++) {
      const ch = chars[end];
      if (quote !== "'" && !escaped && ch === "\\") {
        escaped = true;
        continue;
      }
      if (!escaped && ch === quote) break;
      escaped = false;
    }
    if (end >= chars.length) end = chars.length - 1;
    const multiline = chars.slice(i, end + 1).includes("\n");
    let commandSubDepth = 0;
    for (let j = i; j <= end; j++) {
      const startsCommandSub =
        quote === '"' &&
        chars[j] === "$" &&
        chars[j + 1] === "(" &&
        (j === 0 || chars[j - 1] !== "\\");
      if (startsCommandSub) {
        commandSubDepth++;
        j++;
        continue;
      }
      if (
        quote === '"' &&
        commandSubDepth > 0 &&
        chars[j] === ")" &&
        (j === 0 || chars[j - 1] !== "\\")
      ) {
        commandSubDepth--;
        continue;
      }
      if (commandSubDepth > 0) {
        // Double-quoted $(...) content is executable shell, not prose. Preserve
        // its opening `(` anchor and body so lifecycle calls inside it remain
        // visible to the command-position detector.
        continue;
      }
      if (multiline) {
        if (chars[j] !== "\n") chars[j] = " ";
      } else if (/[&|;({]/.test(chars[j])) {
        // Keep ordinary quoted path/text characters so real invocations with a
        // quoted script path still match, but quoted shell separators must
        // never create a synthetic command-position anchor.
        chars[j] = " ";
      }
    }
    i = end;
  }
  return chars.join("");
}

function maskHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const pending: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (pending.length > 0) {
      const active = pending[0];
      const candidate = active.stripTabs
        ? lines[i].replace(/^\t+/, "")
        : lines[i];
      lines[i] = " ".repeat(lines[i].length);
      if (candidate === active.delimiter) pending.shift();
      continue;
    }
    const heredoc = /<<(-)?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/g;
    for (const match of lines[i].matchAll(heredoc)) {
      const delimiter = match[2] ?? match[3] ?? match[4];
      if (delimiter) {
        pending.push({ delimiter, stripTabs: match[1] === "-" });
      }
    }
  }
  return lines.join("\n");
}

function maskFunctionDefinitions(command: string): string {
  // No brace, no function body to mask. Heredoc/quote masking has already
  // blanked embedded documents, so this bail covers the common large-write
  // command whose only real shell text is the first line.
  if (!command.includes("{")) return command;
  const chars = [...command];
  const source = () => chars.join("");
  // [ \t]* (not \s*) after the anchor: \s* spans newlines, so on a command
  // whose masked heredoc body is thousands of blank-ish lines every anchor
  // rescans the remaining whitespace run — quadratic, and slow enough to trip
  // harness hook timeouts. Same-line whitespace keeps identical coverage (a
  // definition preceded by blank lines anchors at the nearest newline).
  const definition =
    /(?:^|[;\n])[ \t]*(?:(?:function[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*\([ \t]*\)|function[ \t]+[A-Za-z_][A-Za-z0-9_]*)[ \t\n]*\{/g;
  let match = definition.exec(source());
  while (match !== null) {
    const open = match.index + match[0].lastIndexOf("{");
    let depth = 0;
    let quote = "";
    let escaped = false;
    let end = open;
    for (; end < chars.length; end++) {
      const ch = chars[end];
      if (quote) {
        if (quote !== "'" && !escaped && ch === "\\") {
          escaped = true;
          continue;
        }
        if (!escaped && ch === quote) quote = "";
        escaped = false;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) break;
    const start = match.index +
      (match[0].startsWith(";") || match[0].startsWith("\n") ? 1 : 0);
    for (let i = start; i <= end; i++) {
      if (chars[i] !== "\n") chars[i] = " ";
    }
    definition.lastIndex = end + 1;
    match = definition.exec(source());
  }
  return chars.join("");
}

function executableShellText(command: string): string {
  return maskFunctionDefinitions(
    maskHeredocBodies(maskQuotedCommandSeparators(command)),
  );
}

// True only for an executable command that can cross a stage/workflow lifecycle
// boundary. Unlike isEngineToolCall(), this parser deliberately ignores command
// text passed to echo/rg, heredoc bodies, multiline strings, and function
// definitions: flushing subagent holdback is destructive if the apparent
// lifecycle command is only prose.
export function isLifecycleBoundaryCommand(command: string): boolean {
  // Only inspect shell command positions: start-of-input or immediately after
  // a command separator. [ \t]* after the anchor, not \s*: \n is already in the
  // anchor class, and a cross-line \s* rescans masked heredoc whitespace
  // quadratically (see maskFunctionDefinitions). The path-prefix class likewise
  // excludes the anchor characters { and ( : a long run of either is a run of
  // anchor positions, and a prefix class that can consume the run makes every
  // anchor rescan the remainder - the same quadratic through a different door.
  // Unquoted { and ( are shell metacharacters, not path text, so coverage is
  // unchanged.
  const invocation =
    /(?:^|&&|\|\||[;|(\n{])[ \t]*(?:(?:command|exec)\s+)?(?:env(?:\s+-[^\s]+)*\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+)*(?:[^\s"';&|({]+\/)?bun(?:\.exe)?(?:\s+run)?\s+(?:"[^"\n]*aidlc-(orchestrate|state|jump)\.ts"|'[^'\n]*aidlc-(orchestrate|state|jump)\.ts'|[^\s;&|]*aidlc-(orchestrate|state|jump)\.ts)\s+([a-z][a-z0-9-]*)\b/g;
  for (const match of executableShellText(withoutBunLaunchOptions(command)).matchAll(invocation)) {
    const tool = match[1] ?? match[2] ?? match[3];
    const verb = match[4];
    if (tool === "orchestrate" && verb === "report") return true;
    if (tool === "state" && ENGINE_OWNED_STATE_TRANSITIONS.has(verb)) return true;
    if (tool === "jump" && (verb === "execute" || verb === "reopen")) return true;
  }
  const nativeInvocation =
    /(?:^|&&|\|\||[;|(\n{])[ \t]*(?:(?:command|exec)\s+)?(?:env(?:\s+-[^\s]+)*\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+)*(?:"[^"\n]*\/aidlc(?:\.exe)?"|'[^'\n]*\/aidlc(?:\.exe)?'|[^\s"';&|({]*aidlc(?:\.exe)?)[ \t]+engine[ \t]+(orchestrate|state|jump)[ \t]+([a-z][a-z0-9-]*)\b/g;
  for (const match of executableShellText(command).matchAll(nativeInvocation)) {
    const tool = match[1];
    const verb = match[2];
    if (tool === "orchestrate" && (verb === "report" || verb === "park")) return true;
    if (tool === "state" && ENGINE_OWNED_STATE_TRANSITIONS.has(verb)) return true;
    if (tool === "jump" && (verb === "execute" || verb === "reopen")) return true;
  }
  return false;
}

export function delegatedLifecycleCommand(command: string): string | null {
  return delegatedLifecycleCommandAtDepth(command, 0);
}

// PowerShell's own commands that run a command line handed to them as text.
const POWERSHELL_EVALUATORS = new Set(["invoke-expression", "iex"]);
// Commands that start, or give a new name to, the command their words name.
// Their words are not one command line, so a word that names the engine, or
// that PowerShell computes, is beyond this reading.
const POWERSHELL_INDIRECT_RUNNERS = new Set([
  "start-process", "saps", "start", "start-job", "sajb", "start-threadjob", "invoke-command", "icm",
  "invoke-item", "ii", "set-alias", "sal", "new-alias", "nal",
]);
// PowerShell's keywords: the commands they run are in their groups and script
// blocks, which are read as commands of their own.
const POWERSHELL_KEYWORDS = new Set([
  "begin", "break", "catch", "class", "continue", "data", "do", "dynamicparam", "else", "elseif", "end",
  "enum", "exit", "filter", "finally", "for", "foreach", "function", "if", "param", "process", "return",
  "switch", "throw", "trap", "try", "until", "using", "while",
]);
const POWERSHELL_ENCODED_COMMAND = /^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc[a-z]*)$/i;
const POWERSHELL_COMMAND_OPTION = /^-(?:c|co|com|comm|comma|comman|command)$/i;

// One POSIX word that holds `word` exactly.
const posixWord = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * The lifecycle command a command line Claude Code's PowerShell tool runs
 * reaches, read the way PowerShell reads it (powerShellCommandWords): each
 * command it runs, groups and script blocks included, is judged as the same
 * program with the same words by the POSIX reading above. A command PowerShell
 * computes is refused, and the text PowerShell itself runs (Invoke-Expression,
 * a nested pwsh or powershell, cmd /c) is read in turn. Windows names a file
 * in any case, so a script's name is read in lower case.
 */
export function delegatedPowerShellCommand(command: string, depth = 0): string | null {
  if (depth > 8) return "nested shell command beyond guard inspection limit";
  for (const { name, words, computed, dynamic, piped } of powerShellCommandWords(command)) {
    if (dynamic) return "dynamic executable beyond guard inspection";
    // cmd reads ^ as an escape; PowerShell's backtick is already read.
    const namesEngine = words.some((word) => /aidlc/i.test(word.replaceAll("^", "")));
    if (name === null) {
      // A .NET or engine call (::Start, .Invoke, .InvokeScript) runs what it
      // is handed, so one that names the engine is beyond this reading.
      if (namesEngine && words.some((word) => /::|\.invoke/i.test(word))) {
        return "execution wrapper beyond guard inspection";
      }
      continue;
    }
    const program = name.replace(/\.ps1$/, "");
    if (POWERSHELL_KEYWORDS.has(program)) continue;
    // A name made for the engine through the alias: drive.
    if (namesEngine && words.some((word) => /^alias:/i.test(word))) return "execution wrapper beyond guard inspection";
    // An argument array splatted onto the engine is computed.
    if ((namesEngine || /^(?:aidlc|bun)$/.test(program)) && words.some((word) => /^@[\w?:]+$/.test(word))) {
      return "dynamic executable beyond guard inspection";
    }
    const shell = /^(?:pwsh|powershell|cmd)$/.test(program);
    if (POWERSHELL_EVALUATORS.has(program) || shell) {
      // The text a pipe hands a shell or Invoke-Expression is not read here.
      if (piped) return "dynamic shell command beyond guard inspection";
    }
    if (POWERSHELL_EVALUATORS.has(program) || /^(?:pwsh|powershell)$/.test(program)) {
      if (computed) return "dynamic shell command beyond guard inspection";
      if (words.some((word) => POWERSHELL_ENCODED_COMMAND.test(word))) {
        return "encoded shell command beyond guard inspection";
      }
      // Each word alone, the words after -Command, and every word that is not
      // an option: a shell's options are not read here, so every way its
      // words can form the command it runs is read.
      const option = words.findIndex((word) => POWERSHELL_COMMAND_OPTION.test(word));
      const texts = [
        ...words,
        ...(option >= 0 ? [words.slice(option + 1).join(" ")] : []),
        words.filter((word) => !word.startsWith("-")).join(" "),
      ];
      for (const text of texts) {
        const nested = delegatedPowerShellCommand(text, depth + 1);
        if (nested !== null) return nested;
      }
      continue;
    }
    if (program === "cmd") {
      // /c runs the rest of the line, written apart or glued on (/c"...").
      const run = words.findIndex((word) => /^\/[ck]/i.test(word));
      if (run < 0) continue;
      if (computed) return "dynamic shell command beyond guard inspection";
      const text = [words[run].slice(2), ...words.slice(run + 1)].join(" ").replaceAll("^", "");
      const nested = delegatedLifecycleCommandAtDepth(text, depth + 1);
      if (nested !== null) return nested;
      continue;
    }
    if (POWERSHELL_INDIRECT_RUNNERS.has(program)) {
      if (computed || namesEngine) return "execution wrapper beyond guard inspection";
      continue;
    }
    const argv = [program, ...words.map((word) => /\.ts$/i.test(word) ? word.toLowerCase() : word)];
    const nested = delegatedLifecycleCommandAtDepth(argv.map(posixWord).join(" "), depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

function shellWords(input: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\" && input[i + 1] === "\n") {
      i++;
      continue;
    }
    if (escaped) {
      word += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else word += ch;
      started = true;
      continue;
    }
    if (ch === "$" && (input[i + 1] === "'" || input[i + 1] === '"')) {
      quote = input[++i] as "'" | '"';
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
    } else {
      word += ch;
      started = true;
    }
  }
  if (escaped) word += "\\";
  if (started) words.push(word);
  return words;
}

function maskRange(chars: string[], start: number, end: number): void {
  for (let i = start; i <= end; i++) {
    if (chars[i] !== "\n") chars[i] = " ";
  }
}

function commandSubstitutionEnd(source: string, open: number): number {
  let depth = 1;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let i = open + 1; i < source.length; i++) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

function executableSubstitutions(command: string): {
  masked: string;
  bodies: string[];
} {
  const chars = [...command];
  const bodies: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "`") {
      let end = i + 1;
      let innerEscaped = false;
      for (; end < command.length; end++) {
        if (innerEscaped) {
          innerEscaped = false;
          continue;
        }
        if (command[end] === "\\") {
          innerEscaped = true;
          continue;
        }
        if (command[end] === "`") break;
      }
      if (end >= command.length) continue;
      bodies.push(command.slice(i + 1, end));
      maskRange(chars, i, end);
      chars[i] = "$";
      i = end;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      const end = commandSubstitutionEnd(command, i + 1);
      if (end < 0) continue;
      bodies.push(command.slice(i + 2, end));
      maskRange(chars, i, end);
      chars[i] = "$";
      i = end;
    }
  }
  return { masked: chars.join(""), bodies };
}

function heredocSubstitutionBodies(command: string): string[] {
  const bodies: string[] = [];
  const pending: Array<{
    delimiter: string;
    stripTabs: boolean;
    executable: boolean;
    lines: string[];
  }> = [];
  for (const line of command.split("\n")) {
    if (pending.length > 0) {
      const active = pending[0];
      const candidate = active.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === active.delimiter) {
        if (active.executable) {
          bodies.push(...executableSubstitutions(active.lines.join("\n")).bodies);
        }
        pending.shift();
      } else {
        active.lines.push(line);
      }
      continue;
    }
    const heredoc = /<<(-)?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/g;
    for (const match of line.matchAll(heredoc)) {
      const delimiter = match[2] ?? match[3] ?? match[4];
      if (delimiter) {
        pending.push({
          delimiter,
          stripTabs: match[1] === "-",
          executable: match[4] !== undefined,
          lines: [],
        });
      }
    }
  }
  return bodies;
}

function shellCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let parameterExpansionDepth = 0;
  let escaped = false;
  const push = (end: number): void => {
    const segment = command.slice(start, end).trim();
    if (segment) segments.push(segment);
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "$" && command[i + 1] === "{") {
      parameterExpansionDepth++;
      i++;
      continue;
    }
    if (parameterExpansionDepth > 0) {
      if (ch === "}") parameterExpansionDepth--;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|(){}]/.test(command[i - 1]))) {
      push(i);
      const newline = command.indexOf("\n", i + 1);
      if (newline < 0) {
        start = command.length;
        break;
      }
      i = newline;
      start = newline + 1;
      continue;
    }
    if (
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "\n" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}"
    ) {
      push(i);
      if ((ch === "|" || ch === "&") && command[i + 1] === ch) i++;
      start = i + 1;
    }
  }
  push(command.length);
  return segments;
}

function commandBasename(command: string | undefined): string {
  return (command ?? "").replace(/\\/g, "/").split("/").at(-1) ?? "";
}

const UNINSPECTABLE_EXECUTION_WRAPPER = "__aidlc_uninspectable_execution_wrapper__";

function executableArgv(segment: string): string[] {
  let words = shellWords(segment);
  let cursor = 0;
  const skipRedirections = (): void => {
    while (/^\d*(?:<<<|<<-?|<>|>>?|<|>\||<&|>&)/.test(words[cursor] ?? "")) {
      const redirection = words[cursor++];
      if (/^\d*(?:<<<|<<-?|<>|>>?|<|>\||<&|>&)$/.test(redirection)) cursor++;
    }
  };
  const skipPrefixes = (): void => {
    let previous = -1;
    while (cursor !== previous) {
      previous = cursor;
      while (
        ["if", "then", "while", "until", "do", "else", "elif", "!"].includes(
          words[cursor] ?? "",
        )
      ) {
        cursor++;
      }
      skipRedirections();
      while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[cursor] ?? "")) cursor++;
    }
  };

  let allowShellPrefixes = true;
  while (cursor < words.length) {
    if (allowShellPrefixes) skipPrefixes();
    else skipRedirections();
    allowShellPrefixes = false;
    const wrapper = commandBasename(words[cursor]);

    if (wrapper === "time") {
      cursor++;
      while ((words[cursor] ?? "").startsWith("-")) {
        const option = words[cursor++];
        if (["-f", "--format", "-o", "--output"].includes(option)) {
          skipRedirections();
          if (cursor >= words.length) return [];
          cursor++;
        }
      }
      allowShellPrefixes = true;
      continue;
    }

    if (wrapper === "command" || wrapper === "exec") {
      cursor++;
      while (cursor < words.length) {
        skipRedirections();
        const option = words[cursor] ?? "";
        if (option === "--") {
          cursor++;
          break;
        }
        if (!option.startsWith("-")) break;
        if (wrapper === "command") {
          if (/[vV]/.test(option.replace(/^-+/, ""))) return [];
          if (!/^-p+$/.test(option)) return [];
          cursor++;
          continue;
        }
        if (option === "-a") {
          cursor++;
          skipRedirections();
          if (cursor >= words.length) return [];
          cursor++;
          continue;
        }
        if (!/^-[cl]+$/.test(option)) return [];
        cursor++;
      }
      allowShellPrefixes = true;
      continue;
    }

    if (wrapper === "env") {
      cursor++;
      while (cursor < words.length) {
        skipRedirections();
        if (cursor >= words.length) break;
        const word = words[cursor];
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
          cursor++;
          continue;
        }
        if (word === "--") {
          cursor++;
          break;
        }
        const splitOptionIndex = cursor;
        let split: string | null = null;
        let splitRestIndex = cursor + 1;
        if (word.startsWith("-S") && word.length > 2) {
          split = word.slice(2);
        } else if (word.startsWith("--split-string=")) {
          split = word.slice("--split-string=".length);
        } else if (word === "-S" || word === "--split-string") {
          cursor++;
          skipRedirections();
          split = words[cursor] ?? "";
          splitRestIndex = cursor + 1;
        }
        if (split !== null) {
          if (/[\\$`#]/.test(split)) return [UNINSPECTABLE_EXECUTION_WRAPPER];
          words = [
            ...words.slice(0, splitOptionIndex),
            ...shellWords(split),
            ...words.slice(splitRestIndex),
          ];
          cursor = splitOptionIndex;
          continue;
        }
        if (["-u", "--unset", "-C", "--chdir", "-P"].includes(word)) {
          cursor++;
          skipRedirections();
          if (cursor >= words.length) return [];
          cursor++;
          continue;
        }
        if (
          /^-(?:u|C).+/.test(word) ||
          /^(?:--unset|--chdir)=.+/.test(word) ||
          /^-[iv]+$/.test(word) ||
          word === "-" ||
          ["--ignore-environment", "--debug", "--list-signal-handling"].includes(word) ||
          /^--(?:block|default|ignore)-signal(?:=.*)?$/.test(word)
        ) {
          cursor++;
          continue;
        }
        if (word === "-0" || word === "--null") return [];
        if (word === "--help" || word === "--version") return [];
        if (word.startsWith("-")) return [UNINSPECTABLE_EXECUTION_WRAPPER];
        break;
      }
      continue;
    }

    if (wrapper === "nice") {
      cursor++;
      while (cursor < words.length) {
        skipRedirections();
        if (cursor >= words.length) break;
        const word = words[cursor];
        if (word === "--") {
          cursor++;
          break;
        }
        if (word === "--help" || word === "--version") return [];
        if (word === "-n" || word === "--adjustment") {
          cursor++;
          skipRedirections();
          if (!/^[+-]?\d+$/.test(words[cursor] ?? "")) return [];
          cursor++;
          continue;
        }
        if (
          /^-n[+-]?\d+$/.test(word) ||
          /^--adjustment=[+-]?\d+$/.test(word) ||
          /^--?\d+$/.test(word)
        ) {
          cursor++;
          continue;
        }
        if (word.startsWith("-")) return [];
        break;
      }
      continue;
    }

    if (wrapper === "nohup") {
      cursor++;
      const word = words[cursor] ?? "";
      if (word === "--help" || word === "--version") return [];
      if (word === "--") {
        cursor++;
      } else if (word.startsWith("-")) {
        return [];
      }
      continue;
    }

    break;
  }

  return words.slice(cursor);
}

function bunScriptInvocation(argv: string[]): {
  script: string;
  args: string[];
} | null {
  const valueOptions = new Set([
    "-C",
    "--cwd",
    "-r",
    "--preload",
    "--define",
    "--loader",
    "--conditions",
    "--env-file",
    "--config",
  ]);
  const evalOptions = new Set(["-e", "--eval", "-p", "--print"]);
  let cursor = 1;
  const skipOptions = (): boolean => {
    while ((argv[cursor] ?? "").startsWith("-")) {
      const option = argv[cursor];
      if (option === "--") {
        cursor++;
        return true;
      }
      if (evalOptions.has(option)) return false;
      cursor += valueOptions.has(option) && !option.includes("=") ? 2 : 1;
    }
    return true;
  };
  if (!skipOptions()) return null;
  if (argv[cursor] === "run") {
    cursor++;
    if (!skipOptions()) return null;
  }
  const script = commandBasename(argv[cursor]);
  return script ? { script, args: argv.slice(cursor + 1) } : null;
}

function withoutProjectDir(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project-dir") {
      i++;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

// The words a lifecycle script may take as its verb: the first word after
// --project-dir, or the first after `--flag value` pairs (how aidlc-swarm.ts and
// aidlc-plugin.ts read it), or for aidlc-testing-posture.ts the first of its
// verbs anywhere in argv, as that tool reads it.
function scriptVerbCandidates(script: string, args: string[]): string[] {
  if (script === "aidlc-testing-posture.ts") {
    const verb = args.find((arg) => (TESTING_POSTURE_SUBCOMMANDS as readonly string[]).includes(arg));
    return verb === undefined ? [] : [verb];
  }
  const positional = withoutProjectDir(args);
  return [positional[0] ?? "", parseArgs(positional).positional[0] ?? ""];
}

function workspaceMutation(prefix: string, args: string[]): string | null {
  if (args[1] === "--help") return null;
  const workspace = parseWorkspaceCommand(args);
  if (workspace.kind === "switch") {
    return `${prefix} ${workspace.noun} ${workspace.explicit ? "switch" : workspace.name}`;
  }
  if (workspace.kind === "create-intent") return `${prefix} intent create`;
  if (workspace.kind === "archive" || workspace.kind === "unarchive" || workspace.kind === "delete") {
    return `${prefix} intent ${workspace.kind}`;
  }
  if (workspace.kind === "create") {
    return `${prefix} ${args[0] === "space-create" ? "space-create" : "space create"}`;
  }
  return null;
}

// The dispatcher drops its global flags before routing (`intent --json other`
// switches intent), so the guard reads the same words.
function withoutDispatcherFlags(args: string[]): string[] {
  const literal = args.indexOf("--");
  return args.filter((arg, i) => (literal >= 0 && i >= literal) || !LAUNCHER_GLOBAL_FLAGS.has(arg));
}

function delegatedDispatcherCommand(
  prefix: string,
  rawArgs: string[],
): string | null {
  const raw = withoutDispatcherFlags(withoutProjectDir(rawArgs));
  const namespace = raw[0] === "engine" || raw[0] === "system"
    ? raw[0]
    : null;
  const args = namespace ? raw.slice(1) : raw;
  const routePrefix = namespace ? `${prefix} ${namespace}` : prefix;
  const group = args[0] ?? "";
  const verb = args[1] ?? "";
  if (isOneOf(DELEGATED_DISPATCHER_GROUPS, group)) {
    return `${routePrefix} ${group}`;
  }
  if (group === "plugin" && verb === "select" && parseArgs(args.slice(2)).positional.length === 0) return null;
  if (Object.hasOwn(DELEGATED_DISPATCHER_VERBS, group) && isOneOf(DELEGATED_DISPATCHER_VERBS[group], verb)) {
    return `${routePrefix} ${group} ${verb}`;
  }
  if (group === "state" && (DELEGATED_STATE_MUTATIONS.has(verb) || verb === "init" || verb === "set-status")) {
    return `${routePrefix} state ${verb}`;
  }
  return workspaceMutation(routePrefix, args);
}

function delegatedUtilityCommand(
  prefix: string,
  rawArgs: string[],
): string | null {
  const { positional } = parseArgs(rawArgs);
  const verb = positional[0] ?? "";
  if (isOneOf(SELECTION_QUERIES, verb) && positional.length === 1) return null;
  if (isOneOf(DELEGATED_UTILITY_VERBS, verb)) {
    return `${prefix} ${verb}`;
  }
  return workspaceMutation(prefix, positional);
}

function assignment(word: string): { name: string; value: string } | null {
  const match = word.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
  return match ? { name: match[1], value: match[2] } : null;
}

function variableReference(word: string): string | null {
  return word.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/)?.[1] ??
    word.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/)?.[1] ??
    null;
}

function delegatedLifecycleCommandAtDepth(command: string, depth: number): string | null {
  if (depth > 8) return "nested shell command beyond guard inspection limit";
  const heredocBodies = heredocSubstitutionBodies(command);
  const source = maskHeredocBodies(command);
  const substitutions = executableSubstitutions(source);
  for (const body of [...heredocBodies, ...substitutions.bodies]) {
    const nested = delegatedLifecycleCommandAtDepth(body, depth + 1);
    if (nested !== null) return nested;
  }

  // Only standalone literal assignments survive into later command segments.
  // Resolve those values where possible; fail closed when a delegated
  // executable or shell command remains dynamically indeterminate.
  const assignments = new Map<string, string>();
  for (const segment of shellCommandSegments(substitutions.masked)) {
    const segmentWords = shellWords(segment);
    const segmentAssignments = segmentWords.map(assignment);
    if (
      segmentAssignments.length > 0 &&
      segmentAssignments.every((candidate) => candidate !== null)
    ) {
      for (const candidate of segmentAssignments) {
        if (candidate) assignments.set(candidate.name, candidate.value);
      }
      continue;
    }

    let argv = executableArgv(segment);
    const executableVariable = variableReference(argv[0] ?? "");
    if (executableVariable !== null) {
      const value = assignments.get(executableVariable);
      const resolved = value === undefined ? [] : shellWords(value);
      if (resolved.length !== 1) {
        return "dynamic executable beyond guard inspection";
      }
      argv = [resolved[0], ...argv.slice(1)];
    }
    if ((argv[0] ?? "").includes("$")) {
      return "dynamic executable beyond guard inspection";
    }
    const executable = commandBasename(argv[0]);
    if (executable === UNINSPECTABLE_EXECUTION_WRAPPER) {
      return "execution wrapper beyond guard inspection";
    }
    if (executable === "eval") {
      const evalArgs = argv.slice(1);
      if (evalArgs[0] === "--") evalArgs.shift();
      const evalCommand = evalArgs.join(" ");
      const nested = delegatedLifecycleCommandAtDepth(evalCommand, depth + 1);
      if (
        nested === "dynamic executable beyond guard inspection" ||
        nested === "dynamic shell command beyond guard inspection"
      ) {
        return "dynamic eval shell command beyond guard inspection";
      }
      if (nested !== null) return nested;
      if (/[$`\\]/.test(segment)) {
        return "dynamic eval shell command beyond guard inspection";
      }
      continue;
    }
    if (/^(?:ba|da|a|k|z)?sh(?:\.exe)?$/.test(executable)) {
      for (let i = 1; i < argv.length; i++) {
        const option = argv[i];
        if (["-O", "+O", "-o", "+o", "--rcfile", "--init-file"].includes(option)) {
          i++;
          continue;
        }
        if (option === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(option)) {
          let commandIndex = i + 1;
          if (argv[commandIndex] === "--") commandIndex++;
          let nestedCommand = argv[commandIndex] ?? "";
          const commandVariable = variableReference(nestedCommand);
          if (commandVariable !== null) {
            const value = assignments.get(commandVariable);
            if (value === undefined) {
              return "dynamic shell command beyond guard inspection";
            }
            nestedCommand = value;
          }
          if (nestedCommand.includes("$")) {
            return "dynamic shell command beyond guard inspection";
          }
          const nested = delegatedLifecycleCommandAtDepth(nestedCommand, depth + 1);
          if (nested !== null) return nested;
          break;
        }
        if (!option.startsWith("-")) break;
      }
      continue;
    }

    let args = argv.slice(1);
    let script = executable;
    if (/^bun(?:\.exe)?$/.test(executable)) {
      const invocation = bunScriptInvocation(argv);
      if (!invocation) continue;
      script = invocation.script;
      args = invocation.args;
    }
    if (isOneOf(DELEGATED_WHOLE_SCRIPTS, script)) return script;
    if (isOneOf(DELEGATED_LIFECYCLE_SCRIPTS, script)) {
      const refused = scriptVerbCandidates(script, args).find((verb) =>
        (script === "aidlc-state.ts" && DELEGATED_STATE_MUTATIONS.has(verb)) ||
        (Object.hasOwn(DELEGATED_SCRIPT_VERBS, script) && isOneOf(DELEGATED_SCRIPT_VERBS[script], verb))
      );
      if (refused !== undefined) return `${script} ${refused}`;
      if (script === "aidlc-utility.ts") {
        const utility = delegatedUtilityCommand("aidlc-utility.ts", args);
        if (utility !== null) return utility;
      }
      continue;
    }
    if (script === "aidlc.ts") {
      const delegated = delegatedDispatcherCommand("aidlc.ts", args);
      if (delegated !== null) return delegated;
      continue;
    }
    if (/^aidlc(?:\.exe)?$/.test(script)) {
      const delegated = delegatedDispatcherCommand("aidlc", args);
      if (delegated !== null) return delegated;
    }
  }
  return null;
}

export async function run(input: string): Promise<number> {
  let parsed: ClaudeCodeHookInput;
  try {
    const raw: unknown = JSON.parse(input);
    if (!isClaudeCodeHookInput(raw)) return 0;
    parsed = raw;
  } catch {
    return 0;
  }
  // This is the harness trust boundary, not a fence. Never consult policy,
  // memory, session presence, or a bypass before enforcing it.
  if (refuseRuntimeIntegrityViolation(parsed)) return 2;
  if (parsed.tool_name !== "Bash") return 0;
  // The fence stands aside when it is LOWERED for this piece of work, by the
  // guard policy word (off lowers this one) or by the human's own
  // `guard.state-transition off` switch. A human message, however recent, does
  // not lower it: see decideGuard in aidlc-lib.ts for why. A lowered fence lets
  // the command through with one line and one audit row instead of a refusal.
  const standAside = (detail: string): boolean => {
    let projectDir: string;
    try {
      projectDir = resolveProjectDirFromHook(import.meta.url);
    } catch {
      return false; // no workspace to read: the fence stays up
    }
    // A lowered fence belongs to the workflow that lowered it: a conversation
    // that has not joined that workflow keeps the fence up.
    const workflow = enterHookWorkflow(projectDir, parsed.session_id);
    try {
      if (hookStandsOutside(workflow)) return false;
      let gate: ReturnType<typeof decideFence>;
      try {
        gate = decideFence(projectDir, "state-transition", { hookInput: parsed });
      } catch {
        return false;
      }
      if (gate.decision !== "stand-aside") return false;
      if (guardStandAsideSpeaks(gate)) {
        writeGuardStoodAside(guardStoodAsideLine("state-transition", gate.source, detail));
      }
      recordGuardStoodAside(projectDir, {
        fence: "state-transition",
        authority: gate.authority,
        tool: "Bash",
        details: detail,
      });
      return true;
    } finally {
      workflow.restore();
    }
  };
  const agentType = delegatedAgentOf(parsed);
  if (agentType.length === 0) return 0;
  // A command marked as run in PowerShell is read as PowerShell reads it.
  const delegatedCommand = parsed.aidlc_shell === "powershell"
    ? delegatedPowerShellCommand(parsed.tool_input?.command ?? "")
    : delegatedLifecycleCommand(parsed.tool_input?.command ?? "");
  if (delegatedCommand === null) return 0;

  if (standAside(delegatedCommand)) return 0;
  process.stderr.write(
    `Delegated agent "${agentType}" cannot run ${delegatedCommand} because only the main ` +
      "workflow session can change stage status or routing. Return the artifact, contribution, " +
      "or review verdict to the main session without parking, resuming, reporting, routing, " +
      "or presenting an approval question.\n",
  );
  try {
    const workflow = enterHookWorkflow(resolveProjectDirFromHook(import.meta.url), parsed.session_id);
    try {
      if (!hookStandsOutside(workflow)) {
        recordGuardBlockedRow(workflow.projectDir, {
          eventType: "STATE_TRANSITION_BLOCKED",
          hook: "state-transition-guard",
          reason: "delegated-lifecycle",
          tool: "Bash",
          target: delegatedCommand,
          session: validSessionId(typeof parsed.session_id === "string" ? parsed.session_id : undefined),
          intent: workflow.selection?.intent ?? undefined,
          space: workflow.selection?.space,
        });
      }
    } finally {
      workflow.restore();
    }
  } catch {
    return 2;
  }
  return 2;
}

if (import.meta.main) {
  if (process.stdin.isTTY) process.exit(0);
  process.exit(await run(await Bun.stdin.text()));
}
