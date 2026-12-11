// aidlc-opencode-adapter.ts — the opencode hook shim (AUTHORED shell file; the
// aidlc-*.ts hook bodies in <project>/.aidlc/hooks/ are PACKAGED core,
// byte-shared with the Claude Code harness).
//
// opencode has no settings.json/hooks.json hook registry; its extension seam is
// the PLUGIN API (auto-discovered from .opencode/plugin/*.ts, loaded in-process
// by the opencode runtime). This one plugin maps opencode's hook surface onto
// the core hook bodies, each run as a bun subprocess fed the ClaudeCodeHookInput
// JSON shape the core hooks parse (live-verified on opencode 1.17.18). The
// default export serves opencode 1 through server() and OpenCode 2 through
// setup(); the OpenCode 2 section at the end of this file maps V2 moments onto
// the V1 hooks below:
//
//   opencode moment                           -> core hook (Claude event it mirrors)
//   ----------------------------------------------------------------------------
//   chat.message (until a workflow is active) -> aidlc-session-start.ts  (SessionStart)
//   chat.message (every human turn)           -> aidlc-record-human-turn.ts  (UserPromptSubmit)
//   shell.env (every shell command)           -> names the command's chat (AIDLC_SESSION_OVERRIDE)
//   tool.execute.before task                  -> aidlc-deliver-stage-rules.ts rewrite + plan-approval guard (PreToolUse)
//   tool.execute.before other tools           -> entrypoint boundary + state-transition, review-freeze, plan-approval and reviewer-scope guards (PreToolUse)
//   tool.execute.after write|edit|apply_patch -> aidlc-write-audit-log.ts + aidlc-run-sensors.ts (PostToolUse Write|Edit)
//   tool.execute.after bash                   -> aidlc-rebuild-stage-graph.ts (PostToolUse Bash)
//   tool.execute.after todowrite              -> aidlc-sync-workflow-state.ts (PostToolUse TaskUpdate)
//   tool.execute.after task                   -> aidlc-log-subagent.ts    (SubagentStop)
//   event session.idle                        -> aidlc-continue-workflow.ts            (Stop)
//   experimental.session.compacting           -> aidlc-validate-state.ts  (PreCompact)
//
// Stop enforcement: session.idle is a REACTIVE event (opencode has no blocking
// continue-workflow channel), so when the core continue-workflow hook answers {"decision":"block",
// "reason":...} this plugin re-engages the loop by injecting the reason as a new
// session prompt via the SDK client. The plugin knows that prompt by the id of
// the part it sent, so the chat.message arm never mints HUMAN presence for it
// (a synthetic nudge is not a human turn), and loop-guarding stays with the core
// hook's run-mode-aware no-progress ceiling; this shim never counts. The
// prompt's part is synthetic, so the agent reads it and the person's chat does
// not show it. After the person stops a turn (Esc, a session.error
// MessageAbortedError) or rejects a command (permission.replied "reject"), no
// nudge is sent until they write again.
//
// /aidlc: opencode's command.execute.before names the command and its
// arguments. This plugin shows the person what they typed instead of the
// command's template, and the chat.message that follows records it as their
// turn.
//
// Known degradations vs Claude Code (documented in .aidlc/onboarding.md):
//   - session-start's additionalContext has no injection channel; the hook
//     still runs for its side effects (session→intent stamp, state checks).
//   - There is no session-end moment; SESSION_ENDED is not emitted.
//   - Presence minting is skipped for subagent (child) sessions. A parent
//     lookup exception fails closed for that event and is retried later; a
//     response without a session record is treated as a main session.
//   - tool.execute.before carries no active-agent field. Reviewer identity is
//     correlated from chat.message.agent by session; when that field is absent,
//     a child session is treated as scoped registration while a dispatch record
//     exists. This can scope another child worker during that narrow window,
//     but never scopes the main session.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
// emit.ts points this at the projected .aidlc/tools/ copy.
import { windowsScriptLaunch } from "../../../core/tools/aidlc-executable-path.ts";
import { patchTargets } from "../../../core/hooks/review-freeze-command.ts";
// The plugin sync's own reading of its record and of a file's fingerprint.
import { PLUGIN_OWNERSHIP_FILE, parseOwnership } from "../../../core/tools/aidlc-plugin-rules.ts";
import { recordedDigestMatches } from "../../../core/tools/aidlc-review-manifest.ts";

const PROJECTED_INVOKE = "{{INVOKE}}";
const TRUSTED_NAMESPACE = "{{TRUSTED_NAMESPACE}}";
const PROJECTED_TRUSTED_NAMESPACE = TRUSTED_NAMESPACE.startsWith("{{")
  ? "engine"
  : TRUSTED_NAMESPACE;
const DEFAULT_AIDLC_COMMAND = PROJECTED_INVOKE.startsWith("{{")
  ? ["bun", ".aidlc/tools/aidlc.ts", PROJECTED_TRUSTED_NAMESPACE]
  : [...PROJECTED_INVOKE.trim().split(/\s+/), PROJECTED_TRUSTED_NAMESPACE];
// The copy launch's Bun options between `bun` and the dispatcher, as the packager
// spells this tree's launch (copyLaunchPrefix in aidlc-runtime-paths.ts, which
// this plugin does not load: it runs inside opencode, and loads leaf modules only).
const LAUNCH_OPTIONS = DEFAULT_AIDLC_COMMAND.slice(1, -2);
const literalPattern = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LAUNCH_OPTIONS_TEXT = LAUNCH_OPTIONS.length === 0
  ? ""
  : `(?:${LAUNCH_OPTIONS.map(literalPattern).join("[ \\t]+")}[ \\t]+)?`;
// Where a command's script word is: after `bun` and the launch options when it carries them.
function scriptWordIndex(words: readonly string[]): number {
  return LAUNCH_OPTIONS.length > 0 && LAUNCH_OPTIONS.every((word, i) => words[1 + i] === word) ? 1 + LAUNCH_OPTIONS.length : 1;
}

function runCoreHook(
  hookFile: string,
  input: Record<string, unknown>,
  cwd: string,
  aidlcCommand: readonly string[],
  platform: NodeJS.Platform,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    const hook = hookFile.replace(/^aidlc-/, "").replace(/\.ts$/, "");
    // The native engine finds its tree by looking in .claude first, so with
    // Claude Code installed here too a hook would run as Claude Code's.
    const env = {
      ...process.env,
      AIDLC_PROJECT_DIR: cwd,
      CLAUDE_PROJECT_DIR: cwd,
      AIDLC_HARNESS_DIR: ".aidlc",
      AIDLC_HARNESS_NAME: "opencode",
    };
    const [bin, ...prefix] = aidlcCommand;
    if (!bin) return resolve({ stdout: "", stderr: "", code: 0 });
    // Windows starts the native install's aidlc.cmd only through cmd.exe; the
    // project folder then goes by the environment above.
    const viaCmd = windowsScriptLaunch(bin, [...prefix, "hook", hook], platform, env);
    if (viaCmd === "refused") return resolve({ stdout: "", stderr: "", code: 0 }); // fail open
    try {
      const child = viaCmd
        ? spawn(viaCmd.file, viaCmd.args, {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...env, ...viaCmd.env },
          windowsVerbatimArguments: true,
        })
        : spawn(bin, [...prefix, "hook", hook, "--project-dir", cwd], { cwd, stdio: ["pipe", "pipe", "pipe"], env });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
      });
      child.stderr.on("data", (d: Buffer) => {
        err += d.toString();
      });
      child.on("error", () => resolve({ stdout: "", stderr: "", code: 0 })); // fail open
      child.on("close", (code: number | null) =>
        resolve({ stdout: out, stderr: err, code: code ?? 0 })
      );
      // A hook that exits before it reads its input breaks this pipe; its exit
      // still answers through "close".
      child.stdin.on("error", () => {});
      child.stdin.write(JSON.stringify(input));
      child.stdin.end();
    } catch {
      resolve({ stdout: "", stderr: "", code: 0 }); // fail open
    }
  });
}

export type EngineErrorToast = {
  title?: string;
  message: string;
  variant: "info" | "success" | "warning" | "error";
  duration?: number;
};

type ChatPart = { id?: string; type?: string; text?: string; synthetic?: boolean; ignored?: boolean };

// opencode shows a command's whole template as the person's message. When the
// person runs /aidlc, keep the template for the agent (synthetic: sent to the
// model, not shown) and show what they typed (ignored: shown, not sent, so the
// agent reads the request once). Returns what they typed, which is also their
// turn as the human-turn hook reads it (a switch such as `/aidlc --guard-policy
// off` starts with `/aidlc`).
function showTypedCommand(parts: ChatPart[], args: string): string {
  const words = args.trim();
  const typed = words === "" ? "/aidlc" : `/aidlc ${words}`;
  for (const part of parts) if (part.type === "text") part.synthetic = true;
  parts.push({ type: "text", text: typed, ignored: true });
  return typed;
}

// The human-turn hook's first-step note for a long /aidlc line AI-DLC kept
// whole (its firstStepNote key, printed only because this adapter asked), at
// the end of the command's own template: the part showTypedCommand marked for
// the model, so the person's view of their message is unchanged and the agent
// runs `next` with nothing after it instead of writing the words to a file.
function addFirstStepNote(parts: ChatPart[], hookStdout: string): void {
  let note: unknown;
  try {
    note = (JSON.parse(hookStdout) as { firstStepNote?: unknown }).firstStepNote;
  } catch {
    return;
  }
  const template = parts.findLast((part) => part.type === "text" && part.synthetic === true);
  if (typeof note !== "string" || note === "" || template === undefined) return;
  template.text = `${template.text ?? ""}\n\n${note}`;
}

export type PluginInput = {
  client: {
    session: {
      get: (opts: { path: { id: string } }) => Promise<{ data?: { parentID?: string } }>;
      prompt: (opts: {
        path: { id: string };
        body: { parts: Array<{ id?: string; type: "text"; text: string; synthetic?: boolean }> };
      }) => Promise<unknown>;
    };
    // opencode's merged settings; `shell` names the shell bash-tool commands run in.
    config?: {
      get: () => Promise<{ data?: { shell?: unknown } | undefined }>;
    };
    // opencode's SDK client exposes the TUI toast (`POST /tui/show-toast`);
    // optional because a headless `opencode run` has no TUI to show it on.
    tui?: {
      showToast: (opts: { body: EngineErrorToast }) => Promise<unknown>;
    };
  };
  directory: string;
  /** Unit-test seam. Production uses the build-time list embedded by emit.ts. */
  aidlcEntrypoints?: ReadonlySet<string>;
  /** Unit-test seam. Production uses the projected framework dispatcher. */
  aidlcCommand?: readonly string[];
  /** Unit-test seam. Production uses the running platform. */
  platform?: NodeJS.Platform;
};

const AIDLC_BUN_PREFIX = new RegExp(`^bun[ \\t]+${LAUNCH_OPTIONS_TEXT}\\.aidlc/(?:tools|hooks)/`);
const AIDLC_ENTRYPOINT = /^\.aidlc\/(tools|hooks)\/([A-Za-z0-9][A-Za-z0-9._-]*\.ts)$/;

// emit.ts replaces the empty array with every packaged .aidlc/{tools,hooks}/*.ts
// path. The adapter can then reject a newly-authored payload.ts even though the
// host's coarse bash permission glob matches it.
const shippedAidlcEntrypoints: ReadonlySet<string> = new Set<string>(
  /* @aidlc-shipped-entrypoints@ */ [],
);

const PROJECTED_BUN_TOOLS = DEFAULT_AIDLC_COMMAND[0] === "bun"
  ? (DEFAULT_AIDLC_COMMAND.at(-2) ?? "").replace(/aidlc\.ts$/, "")
  : null;

const PROJECTED_HARNESS_DIR = PROJECTED_BUN_TOOLS?.split("/")[0] ?? null;

// "changed" carries the plugin whose record lists the file.
type PluginSyncEntry = "written" | "unrecorded" | { changed: string };

// Whether an entrypoint is a file a plugin sync installed and nobody changed
// since, decided as the sync decides it: any record that lists the path with a
// digest naming the file admits it; a listed file that cannot be read is not
// installed.
function pluginSyncEntry(
  projectDir: string,
  entrypoint: string,
): PluginSyncEntry {
  if (PROJECTED_HARNESS_DIR === null) return "unrecorded";
  const recordedPath = `${PROJECTED_HARNESS_DIR}/${entrypoint}`;
  const dataDir = join(projectDir, PROJECTED_HARNESS_DIR, "tools", "data");
  const listed: Array<{ plugin: string; sha256: string }> = [];
  try {
    for (const name of readdirSync(dataDir)) {
      const key = name.match(PLUGIN_OWNERSHIP_FILE)?.[1];
      const record = key === undefined ? null : parseOwnership(join(dataDir, name));
      if (record === null || record.name !== key) continue;
      for (const file of record.files) {
        if (file.path === recordedPath) listed.push({ plugin: record.name, sha256: file.sha256 });
      }
    }
    if (listed.length === 0) return "unrecorded";
    const target = join(projectDir, PROJECTED_HARNESS_DIR, entrypoint);
    return listed.some((entry) => recordedDigestMatches(target, entry.sha256))
      ? "written"
      : { changed: listed[0].plugin };
  } catch {
    return "unrecorded";
  }
}

// opencode runs bash-tool commands with its `shell` setting, else /bin/sh on
// POSIX and COMSPEC (cmd.exe) on Windows. The boundary reads a command the way
// that shell would: "posix" for sh, bash, dash, zsh and ksh, "powershell" for
// pwsh and powershell on Linux and macOS, "windows-powershell" for Windows
// PowerShell 5.1 (which hands a program one command line), "windows-pwsh" for
// PowerShell 7 on Windows (which hands a program its arguments as written, and
// a .cmd file one command line), and "cmd" for cmd.exe. Any other shell, or
// one it cannot learn, is "strict": no AIDLC command passes there.
export type ShellDialect = "posix" | "powershell" | "windows-powershell" | "windows-pwsh" | "cmd" | "strict";

const POSIX_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);
const POWERSHELLS = new Set(["pwsh", "powershell"]);

/** `configured` is the `shell` setting, null when unset, false when unreadable. */
function shellDialect(configured: string | null | false, platform: NodeJS.Platform = process.platform): ShellDialect {
  if (configured === false) return "strict";
  let shell = configured?.trim() ?? "";
  if (shell === "") {
    if (platform !== "win32") return "posix";
    shell = process.env.COMSPEC?.trim() || "cmd.exe";
  }
  const name = shell.replaceAll("\\", "/").split("/").pop()?.toLowerCase().replace(/\.exe$/, "") ?? "";
  if (POSIX_SHELLS.has(name)) return "posix";
  if (POWERSHELLS.has(name)) {
    if (platform !== "win32") return "powershell";
    return name === "pwsh" ? "windows-pwsh" : "windows-powershell";
  }
  return name === "cmd" ? "cmd" : "strict";
}

/**
 * Parse one expansion-free shell command into argv, or reject shell syntax.
 * Under a POSIX shell an argument may carry apostrophes and line breaks in the
 * usual forms: single quotes (with '\'' or '"'"' for an apostrophe), double
 * quotes, and backslash escapes. Each stays one word handed to the tool.
 * Chaining, redirection, expansion, command substitution, line continuations
 * and $'...' (which /bin/sh may not read as one word) are refused. Under
 * PowerShell a word may be double- or single-quoted (with '' for an
 * apostrophe), line breaks included; under cmd.exe, which reads a single quote
 * as a plain character and ends the command at a line break, only plain words
 * and double-quoted text on one line are read, and $ and the backtick, which
 * cmd.exe never expands, are plain characters.
 */
function directShellWords(command: string, dialect: ShellDialect = "posix"): string[] | null {
  if (dialect === "strict") return null;
  const posix = dialect === "posix";
  const powerShell = dialect === "powershell" || dialect === "windows-powershell" || dialect === "windows-pwsh";
  // Windows PowerShell builds one command line for the program to split again.
  const windowsPs = dialect === "windows-powershell";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
  if (dialect === "cmd" && /[\x00-\x08\x0a-\x1f\x7f-\x9f]/.test(command)) return null;
  // PowerShell reads the typographic quotes as quotes.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
  if (powerShell && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2018-\u201f]/u.test(command)) return null;
  // A PowerShell quote opens and closes a whole word: "a""b" and 'a'b join
  // beyond this reading.
  const wordEnds = (at: number): boolean => at >= command.length || command[at] === " " || command[at] === "\t";
  // cmd.exe replaces a %NAME% pair even inside quotes, and a !NAME! pair when
  // delayed expansion is on; a lone % or ! stays.
  const percentPair = command.indexOf("%") !== command.lastIndexOf("%");
  const bangPair = command.indexOf("!") !== command.lastIndexOf("!");
  const words: string[] = [];
  // A trailing backslash escapes the quote the program reads around a word,
  // and Windows PowerShell drops an empty argument and splits a bare -x.y.
  const keep = (done: string): boolean => {
    if ((dialect === "cmd" || windowsPs) && done.endsWith("\\")) return false;
    if (windowsPs && (done === "" || /^-[^-].*\./.test(done))) return false;
    words.push(done);
    return true;
  };
  let word = "";
  let wordStarted = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        if (powerShell && command[i + 1] === "'") {
          word += "'";
          i++;
          continue;
        }
        quote = null;
        if (powerShell && !wordEnds(i + 1)) return null;
      } else if (windowsPs && ch === '"') {
        // Windows PowerShell hands it on unescaped.
        return null;
      } else {
        word += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        if (powerShell && !wordEnds(i + 1)) return null;
        continue;
      }
      // cmd.exe expands neither: they are text there.
      if ((ch === "`" || ch === "$") && dialect !== "cmd") return null;
      if (posix && ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === "\n" || next === "\r") return null;
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          word += next;
          i++;
          continue;
        }
      }
      if (dialect === "cmd" && ((ch === "%" && percentPair) || (ch === "!" && bangPair))) return null;
      // The program's own argument reader takes \" as a quote inside the word.
      if ((dialect === "cmd" || windowsPs) && ch === "\\" && command[i + 1] === '"') return null;
      word += ch;
      continue;
    }
    if (ch === '"' || (ch === "'" && (posix || powerShell))) {
      if (powerShell && wordStarted) return null;
      quote = ch;
      wordStarted = true;
      continue;
    }
    if (ch === "'") return null;
    if (ch === "\\") {
      if (!posix || i + 1 >= command.length) return null;
      const next = command[++i];
      if (next === "\n" || next === "\r") return null;
      word += next;
      wordStarted = true;
      continue;
    }
    // cmd.exe expands neither $ nor the backtick: they are plain text there.
    if (dialect === "cmd" && (ch === "$" || ch === "`")) {
      word += ch;
      wordStarted = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (wordStarted) {
        if (!keep(word)) return null;
        word = "";
        wordStarted = false;
      }
      continue;
    }
    if (
      ch === "\n" ||
      ch === "\r" ||
      ch === "`" ||
      ch === "$" ||
      ch === "#" ||
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">" ||
      (!posix && (ch === "%" || ch === "!" || ch === "^" || ch === "{" || ch === "}" || ch === "@")) ||
      // PowerShell splits a word at other whitespace, reads a list or a
      // wildcard, and globs on Linux and macOS.
      (powerShell && (/\s/.test(ch) || ch === "," || ch === "[" || ch === "]" || ch === "*" || ch === "?"))
    ) {
      return null;
    }
    word += ch;
    wordStarted = true;
  }
  if (quote !== null) return null;
  if (wordStarted && !keep(word)) return null;
  return words;
}

const UNKNOWN_SHELL =
  "AI-DLC runs its commands when opencode's shell is sh, bash, dash, zsh, ksh, PowerShell or cmd.exe, " +
  "and could not confirm that here. Run the command again; if it is refused again, set \"shell\" in " +
  "opencode's settings to one of these, or remove that setting.";

// A request `next` takes from a file instead of the command line, so no shell
// reads the person's words on the way.
const REQUEST_FILE = "aidlc/.aidlc-engine/request-text/request.txt";
const REQUEST_FILE_STEP =
  "Write the person's request, exactly as they typed it, with your file tool to " +
  `${REQUEST_FILE} in this project, and run the same command with --request-file ${REQUEST_FILE} ` +
  "in place of the request's words. AI-DLC reads the file and removes it.";
const NEXT_COMMAND = new RegExp(
  `^(?:aidlc|bun[ \\t]+${LAUNCH_OPTIONS_TEXT}\\.aidlc/tools/aidlc\\.ts)[ \\t]+${PROJECTED_TRUSTED_NAMESPACE}[ \\t]+orchestrate[ \\t]+next(?:[ \\t]|$)`,
);
const CMD_REQUEST_REFUSAL =
  `A line break or a %NAME% or !NAME! pair cannot reach AI-DLC through cmd.exe. ${REQUEST_FILE_STEP}`;

// cmd.exe ends a command at a line break and replaces a %NAME% pair, and a
// !NAME! pair with delayed expansion on, even inside quotes.
function cmdCannotCarry(command: string): boolean {
  const pair = (ch: string) => command.indexOf(ch) !== command.lastIndexOf(ch);
  return /[\r\n]/.test(command) || pair("%") || pair("!");
}

// On Windows `aidlc` is the aidlc.cmd launcher. PowerShell hands it one command
// line with a word that has no space unquoted (PowerShell 7 too, for a .cmd
// file), and cmd.exe reads & | < > ^, a line break, a %NAME% pair and, with
// delayed expansion on, a !NAME! pair in what it is handed. cmd.exe itself
// keeps & | < > ^ inside double quotes; nothing on Windows keeps the rest, or
// a " inside a word or a trailing backslash, through that command line, so a
// request goes through a file.
function launcherRefusal(args: string[], dialect: ShellDialect, next: boolean): string | null {
  const line = args.join(" ");
  const kept = next
    ? REQUEST_FILE_STEP
    : "Ask the person how to write the text, since the launcher cannot carry it as written on Windows, " +
      "and run the command again with their words.";
  if (args.some((arg) => /[\r\n]/.test(arg)) || /%[^%]*%/.test(line) || /![^!]*!/.test(line)) {
    return `A line break or a %NAME% or !NAME! pair cannot reach AI-DLC through the aidlc launcher. ${kept}`;
  }
  if (dialect === "windows-pwsh" && args.some((arg) => arg.includes('"') || arg.endsWith("\\"))) {
    return `A " inside a word or a trailing backslash cannot reach AI-DLC through the aidlc launcher. ${kept}`;
  }
  if (dialect === "windows-pwsh" && args.includes("")) {
    return "PowerShell drops an empty argument on its way to the aidlc launcher. Leave it out and run the command again.";
  }
  if (args.some((arg) => /[&|<>^]/.test(arg))) {
    return (
      "When PowerShell runs the aidlc launcher, cmd.exe reads &, |, <, > and ^ in its arguments again. " +
      "Set \"shell\" in opencode's settings to cmd.exe, or remove that setting, and run the command again " +
      "with the text in double quotes."
    );
  }
  return null;
}

/** Return a denial reason only when the static AIDLC allow-prefix would match. */
function aidlcBashBoundaryViolation(
  command: string,
  allowedEntrypoints: ReadonlySet<string> = shippedAidlcEntrypoints,
  dialect: ShellDialect = "posix",
  projectDir: string | null = null,
): string | null {
  if (/^aidlc(?:[ \t]|$)/.test(command)) {
    if (dialect === "strict") return UNKNOWN_SHELL;
    const words = directShellWords(command, dialect);
    if (words?.[0] === "aidlc") {
      if (dialect !== "windows-powershell" && dialect !== "windows-pwsh") return null;
      return launcherRefusal(words.slice(1), dialect, NEXT_COMMAND.test(command));
    }
    if (dialect === "cmd" && NEXT_COMMAND.test(command) && cmdCannotCarry(command)) {
      return CMD_REQUEST_REFUSAL;
    }
    return (
      "AIDLC bash permission allows one direct invocation of a framework tool only. " +
      "Do not use chaining, redirection, expansion, or command substitution."
    );
  }
  if (PROJECTED_BUN_TOOLS === null) {
    return null;
  }
  if (!AIDLC_BUN_PREFIX.test(command)) return null;
  if (dialect === "strict") return UNKNOWN_SHELL;
  const words = directShellWords(command, dialect);
  const target = words?.[words === null ? 1 : scriptWordIndex(words)]?.match(AIDLC_ENTRYPOINT);
  if (words?.[0] === "bun" && target) {
    const entrypoint = `${target[1]}/${target[2]}`;
    if (allowedEntrypoints.has(entrypoint)) return null;
    if (projectDir !== null) {
      const synced = pluginSyncEntry(projectDir, entrypoint);
      if (synced === "written") return null;
      // opencode keeps no list of plugins, so the sync is told the plugin's
      // folder, in the placeholder syncCommand prints when it has none.
      const sync = (plugin: string) =>
        `\`${DEFAULT_AIDLC_COMMAND.join(" ")} plugin sync --plugin-root <${plugin}'s folder>\``;
      return synced === "unrecorded"
        ? `.aidlc/${entrypoint} is not an installed AI-DLC or plugin file, so it was not run. ` +
            `Run a shipped tool, or run ${sync("plugin")} to install the plugin's tools.`
        : `.aidlc/${entrypoint} has changed since the plugin sync installed it, so it was not run. ` +
            `To keep the change, move the file somewhere else, then run ${sync(synced.changed)} again; ` +
            "it puts the plugin's own version back.";
    }
  }
  if (words === null && dialect === "cmd" && NEXT_COMMAND.test(command) && cmdCannotCarry(command)) {
    return CMD_REQUEST_REFUSAL;
  }
  return (
    "AIDLC bash permission allows one direct invocation of an .aidlc tool or hook only. " +
    "Use an unchanged .aidlc entrypoint without chaining, redirection, expansion, or command substitution."
  );
}

/** Extract every source and destination path touched by an apply_patch call. */
function applyPatchPaths(args: Record<string, unknown>): string[] {
  const patch =
    (args.patchText as string) ??
    (args.patch as string) ??
    (args.command as string) ??
    "";
  return Array.from(new Set(patchTargets(patch).map((target) => target.path).filter((p) => p.length > 0)));
}

type ReviewerCall = {
  toolName: "Read" | "Edit" | "Write" | "LS" | "Glob" | "Grep" | "Bash";
  toolInput: Record<string, unknown>;
};

function reviewerCalls(tool: string, args: Record<string, unknown>): ReviewerCall[] {
  if (tool === "bash") {
    return [{ toolName: "Bash", toolInput: { command: (args.command as string) ?? "" } }];
  }
  if (tool === "read") {
    return [{
      toolName: "Read",
      toolInput: { file_path: (args.filePath as string) ?? (args.path as string) ?? "" },
    }];
  }
  if (tool === "write") {
    return [{
      toolName: "Write",
      toolInput: { file_path: (args.filePath as string) ?? (args.path as string) ?? "" },
    }];
  }
  if (tool === "edit") {
    return [{
      toolName: "Edit",
      toolInput: { file_path: (args.filePath as string) ?? (args.path as string) ?? "" },
    }];
  }
  if (tool === "glob") {
    return [{
      toolName: "Glob",
      toolInput: {
        pattern: (args.pattern as string) ?? "",
        path: (args.path as string) ?? "",
      },
    }];
  }
  if (tool === "grep") {
    return [{
      toolName: "Grep",
      toolInput: {
        pattern: (args.pattern as string) ?? "",
        path: (args.path as string) ?? "",
        glob: (args.include as string) ?? "",
      },
    }];
  }
  if (tool === "list") {
    return [{
      toolName: "LS",
      toolInput: { path: (args.path as string) ?? "" },
    }];
  }
  if (tool === "apply_patch") {
    return applyPatchPaths(args).map((filePath) => ({
      toolName: "Write",
      toolInput: { file_path: filePath },
    }));
  }
  return [];
}

function sessionStartHandled(stdout: string): boolean {
  try {
    const parsed = JSON.parse(stdout) as { additionalContext?: unknown };
    return typeof parsed.additionalContext === "string";
  } catch {
    return false;
  }
}

/**
 * The OpenCode 1 plugin: returns the hook map keyed by V1 hook name. OpenCode 2
 * does not run it; its `setup` entry (below) feeds V2 events into this same map.
 * Not exported by name: OpenCode 1 loads every exported function of a plugin
 * module as a plugin, so the module exports only its default object.
 */
async function createV1Adapter({
  client,
  directory,
  aidlcEntrypoints = shippedAidlcEntrypoints,
  aidlcCommand = DEFAULT_AIDLC_COMMAND,
  platform = process.platform,
}: PluginInput) {
  const runCore = (
    hookFile: string,
    input: Record<string, unknown>,
    _cwd = directory,
  ) => runCoreHook(hookFile, input, directory, aidlcCommand, platform);

  // The rebuild-stage-graph hook writes one line, or none: the engine-error
  // relay ({"systemMessage": <exact directive.message>}, with no note for the
  // model here) or the setter's say-once note (handModelNote, below). opencode
  // has no hook-to-transcript channel, so the closest human surface for the
  // relay is a TUI toast. It is transient, which is why the opencode conductor
  // skill still prints the message verbatim as well. A headless `opencode run`
  // has no TUI: the request may fail and that is fine.
  // The write-audit-log hook's line (a Code Generation plan step ticked, the
  // person's progress line) rides the same toast, as information.
  async function showRelayToast(stdout: string, variant: EngineErrorToast["variant"] = "error"): Promise<void> {
    let message: string | null = null;
    try {
      const parsed = JSON.parse(stdout) as { systemMessage?: unknown };
      if (typeof parsed.systemMessage === "string" && parsed.systemMessage.length > 0) {
        message = parsed.systemMessage;
      }
    } catch {
      return;
    }
    if (message === null || typeof client.tui?.showToast !== "function") return;
    try {
      await client.tui.showToast({
        body: { title: "AI-DLC", message, variant },
      });
    } catch {
      /* no TUI attached (headless run) - the toast is best-effort */
    }
  }

  // A PostToolUse note for the model (`hookSpecificOutput.additionalContext`,
  // the setter's say-once order with its lines) follows the result the model
  // reads. The TUI draws a bash call from its metadata.output, so the person
  // does not see it.
  function handModelNote(stdout: string, output?: { output?: string }): void {
    if (typeof output?.output !== "string") return;
    let note: unknown;
    try {
      note = (JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: unknown } })
        .hookSpecificOutput?.additionalContext;
    } catch {
      return;
    }
    if (typeof note !== "string" || note === "") return;
    output.output = `${output.output.trimEnd()}\n\n${note}`;
  }

  // Sessions whose session-start hook reached an active workflow.
  const started = new Set<string>();
  // Main sessions that delivered a real human turn. Stop enforcement keys on
  // this lighter latch because workflow state can be created during turn one.
  const sawHumanTurn = new Set<string>();
  // Sessions confirmed as main (no parentID) — presence + continue-workflow enforcement
  // apply only to these; child (task-tool) sessions are workers, not humans.
  const mainSession = new Map<string, boolean>();
  const sessionAgent = new Map<string, string>();
  const idleInFlight = new Set<string>();
  // Main sessions whose turn the person stopped (Esc) or in which they rejected
  // a command. The person stopped on purpose, so the idle that follows sends no
  // nudge until they write again.
  const interrupted = new Set<string>();
  // A Reject whose conversation could not be confirmed: every main session
  // waits for the person until they write again.
  let rejectedUnowned = false;
  // What the person typed through /aidlc, by session, set by opencode's own
  // command hook. Only the message carrying the part it added reads it.
  const typedCommands = new Map<string, string>();
  // The ids of the nudge parts this plugin sent. opencode hands a part to
  // chat.message with the id it was sent with (1.18.18), so the plugin knows
  // its own nudge by that, never by its words.
  const ownNudgeParts = new Set<string>();
  // The shell opencode runs bash-tool commands in, read once from its settings.
  // An unreadable setting reads every command strictly and is asked again.
  let dialect: ShellDialect | null = null;
  async function currentShellDialect(): Promise<ShellDialect> {
    if (dialect !== null) return dialect;
    if (!client.config) return shellDialect(null, platform);
    try {
      const settings = (await client.config.get()).data;
      if (!settings) return shellDialect(false, platform);
      dialect = shellDialect(typeof settings.shell === "string" ? settings.shell : null, platform);
      return dialect;
    } catch {
      return shellDialect(false, platform);
    }
  }

  // The guards judge the workflow of a bound session. A child (task-tool)
  // session skips SessionStart and has no binding, so send the main session
  // that owns it. An owner that cannot be looked up is not guessed: an unbound
  // child id would be judged under whatever workflow the shared cursor names,
  // so the call is refused and the next one looks again.
  const ownerSession = new Map<string, string>();
  async function owningSession(sessionID: string): Promise<string> {
    const cached = ownerSession.get(sessionID);
    if (cached !== undefined) return cached;
    let current = sessionID;
    try {
      for (let depth = 0; depth < 8; depth++) {
        const s = await client.session.get({ path: { id: current } });
        // An answer without the session record confirms nothing.
        if (!s.data) throw new Error("no session record");
        const parent = s.data.parentID;
        if (!parent) break;
        current = parent;
      }
    } catch {
      throw new Error("AI-DLC could not confirm which conversation owns this tool call; retry it.");
    }
    ownerSession.set(sessionID, current);
    return current;
  }

  // The owning session for a record forward: a child whose owner cannot be
  // looked up is forwarded with no session rather than its own unbound id, so
  // nothing of a child's is bound as a chat of its own.
  async function owningSessionOrNone(sessionID: string): Promise<string | undefined> {
    try {
      return await owningSession(sessionID);
    } catch {
      return undefined;
    }
  }

  async function isMainSession(sessionID: string): Promise<boolean> {
    const cached = mainSession.get(sessionID);
    if (cached !== undefined) return cached;
    try {
      const s = await client.session.get({ path: { id: sessionID } });
      const main = !s.data?.parentID;
      mainSession.set(sessionID, main);
      return main;
    } catch {
      // An uncertain child must never record-human-turn human presence. Do not cache the
      // transient failure; a later event gets a fresh lookup.
      return false;
    }
  }

  return {
    "chat.message": async (
      input: { sessionID: string; agent?: string },
      output: { parts: ChatPart[] },
    ) => {
      if (input.agent) sessionAgent.set(input.sessionID, input.agent);
      const command = typedCommands.get(input.sessionID);
      const typed = command !== undefined &&
          output.parts.some((p) => p.type === "text" && p.ignored === true && p.text === command)
        ? command
        : null;
      // Another message (a nudge sent at the same moment) leaves it for the command's own.
      if (typed !== null) typedCommands.delete(input.sessionID);
      // Never treat this plugin's own continue-workflow-nudge injection as a human turn.
      if (output.parts.some((p) => p.id !== undefined && ownNudgeParts.delete(p.id))) return;
      // What the person typed is every text part opencode does not mark as its
      // own: it leads with a synthetic note when an editor's open file or
      // selection rides the message (opencode in Zed's terminal, or in VS
      // Code's with the editor extension), and a client may send their words
      // in more than one part. A message with none forwards its first text
      // part.
      const texts = output.parts.filter((p) => p.type === "text");
      const own = texts.filter((p) => p.synthetic !== true && p.ignored !== true);
      const said = own.length > 0 ? own.map((p) => p.text ?? "").join("\n") : texts[0]?.text;
      if (!(await isMainSession(input.sessionID))) return;
      sawHumanTurn.add(input.sessionID);
      interrupted.delete(input.sessionID);
      rejectedUnowned = false;
      if (!started.has(input.sessionID)) {
        const result = await runCore(
          "aidlc-session-start.ts",
          {
            hook_event_name: "SessionStart",
            source: "startup",
            session_id: input.sessionID,
          },
          directory,
        );
        // A fresh project has no state yet, so the core hook emits no context.
        // Retry on later human turns until an active workflow is available.
        if (sessionStartHandled(result.stdout)) started.add(input.sessionID);
      }
      const recorded = await runCore(
        "aidlc-record-human-turn.ts",
        {
          hook_event_name: "UserPromptSubmit",
          session_id: input.sessionID,
          prompt: typed ?? said ?? "",
          // The one line of this hook's that reaches opencode's agent, and only for a typed /aidlc.
          ...(typed !== null ? { wants_first_step_note: true } : {}),
        },
        directory,
      );
      if (typed !== null) addFirstStepNote(output.parts, recorded.stdout);
    },

    "command.execute.before": async (
      input: { command: string; sessionID: string; arguments: string },
      output: { parts: ChatPart[] },
    ) => {
      if (input.command !== "aidlc") return;
      typedCommands.set(input.sessionID, showTypedCommand(output.parts, input.arguments));
    },

    // One opencode process hosts every chat of a window, so the process tree
    // names only the chat that started last. opencode asks for each shell
    // command's environment and names the chat it runs for; that chat's owner
    // makes the engine act on its own work. opencode's own terminal names no chat.
    "shell.env": async (
      input: { cwd: string; sessionID?: string; callID?: string },
      output: { env: Record<string, string> },
    ) => {
      if (!input.sessionID) return;
      try {
        output.env.AIDLC_SESSION_OVERRIDE = await owningSession(input.sessionID);
        output.env.AIDLC_SESSION_OVERRIDE_SOURCE = "payload";
      } catch {
        // A throw here fails the person's command; unconfirmed, the engine finds the chat as before.
      }
    },

    "tool.execute.before": async (
      // `agent` is supplied by OpenCode 2, whose tool events name the calling
      // agent; OpenCode 1 omits it and the chat.message correlation is used.
      input: { tool: string; sessionID: string; callID: string; agent?: string },
      output: { args: Record<string, unknown> },
    ) => {
      const args = output.args ?? {};
      if (input.tool === "task") {
        const dispatch = await runCore(
          "aidlc-deliver-stage-rules.ts",
          {
            hook_event_name: "PreToolUse",
            session_id: await owningSessionOrNone(input.sessionID),
            tool_name: "task",
            tool_input: args,
            cwd: directory,
          },
          directory,
        );
        if (dispatch.code === 2) {
          throw new Error(
            dispatch.stderr.trim() ||
              "required active-stage rules could not be loaded for subagent dispatch",
          );
        }
        if (dispatch.stdout.trim()) {
          try {
            const parsed = JSON.parse(dispatch.stdout) as {
              hookSpecificOutput?: {
                updatedInput?: Record<string, unknown>;
              };
            };
            if (parsed.hookSpecificOutput?.updatedInput) {
              // opencode runs the tool with the object it handed over, not a new one put in output.args.
              Object.assign(args, parsed.hookSpecificOutput.updatedInput);
            }
          } catch {
            throw new Error(
              "AIDLC deliver-stage-rules hook returned invalid rewrite output",
            );
          }
        }
      }
      const namedAgent = input.agent ?? sessionAgent.get(input.sessionID);
      const delegatedAgent =
        namedAgent?.startsWith("aidlc-") && namedAgent.endsWith("-agent")
          ? namedAgent
          : null;
      if (input.tool === "bash") {
        const command = (args.command as string) ?? "";
        const violation = aidlcBashBoundaryViolation(
          command,
          aidlcEntrypoints,
          await currentShellDialect(),
          directory,
        );
        if (violation) throw new Error(violation);
        // State-transition guard, parallel to the Claude/Kiro/Codex PreToolUse
        // wiring: runtime integrity, and a named worker's lifecycle and routing
        // commands. A direct stage-status verb is the state CLI's own to refuse.
        const guard = await runCore(
          "aidlc-state-transition-guard.ts",
          {
            hook_event_name: "PreToolUse",
            // The guards judge the workflow of the session that owns this call.
            session_id: await owningSession(input.sessionID),
            tool_name: "Bash",
            tool_input: { command },
            cwd: directory,
            ...(delegatedAgent ? { agent_type: delegatedAgent } : {}),
          },
          directory,
        );
        if (guard.code === 2) {
          throw new Error(
            guard.stderr.trim() ||
              "stage status is changed by the workflow tools, not by hand: use aidlc-orchestrate.ts report instead of calling aidlc-state.ts directly",
          );
        }
      }

      // Review-freeze (§12a terminal-receipt write-freeze): runs for EVERY
      // agent - unlike reviewer-scope there is no identity gate, because any
      // produces[] write voids a fresh READY receipt regardless of who makes
      // it. The core hook self-filters to write tools and fails open.
      if (
        input.tool === "bash" ||
        input.tool === "write" ||
        input.tool === "edit" ||
        input.tool === "apply_patch"
      ) {
        const freezeCalls =
          input.tool === "bash"
            ? [{ toolName: "Bash", toolInput: { command: (args.command as string) ?? "" } }]
            : (input.tool === "apply_patch" ? applyPatchPaths(args) : [
                (args.filePath as string) ?? (args.path as string) ?? "",
              ])
                .filter((filePath) => filePath.length > 0)
                .map((filePath) => ({
                  toolName: input.tool === "edit" ? "Edit" : "Write",
                  toolInput: { file_path: filePath },
                }));
        for (const call of freezeCalls) {
          const freeze = await runCore(
            "aidlc-review-freeze.ts",
            {
              hook_event_name: "PreToolUse",
              session_id: await owningSession(input.sessionID),
              tool_name: call.toolName,
              tool_input: call.toolInput,
              cwd: directory,
            },
            directory,
          );
          if (freeze.code === 2) {
            throw new Error(
              freeze.stderr.trim() ||
                "review-freeze: this write would invalidate a fresh READY review receipt",
            );
          }
        }
      }

      // Plan-approval guard: workspace mutations share the same normalized
      // calls as review-freeze, while task dispatches carry the explicit
      // approval target and Testing Contract markers.
      if (
        input.tool === "bash" ||
        input.tool === "write" ||
        input.tool === "edit" ||
        input.tool === "apply_patch"
      ) {
        const planCalls =
          input.tool === "bash"
            ? [{ toolName: "Bash", toolInput: { command: (args.command as string) ?? "" } }]
            : (input.tool === "apply_patch" ? applyPatchPaths(args) : [
                (args.filePath as string) ?? (args.path as string) ?? "",
              ])
                .filter((filePath) => filePath.length > 0)
                .map((filePath) => ({
                  toolName: input.tool === "edit" ? "Edit" : "Write",
                  toolInput: { file_path: filePath },
                }));
        for (const call of planCalls) {
          const guard = await runCore(
            "aidlc-plan-approval-guard.ts",
            {
              hook_event_name: "PreToolUse",
              tool_name: call.toolName,
              tool_input: call.toolInput,
              session_id: await owningSession(input.sessionID),
              cwd: directory,
            },
            directory,
          );
          if (guard.code === 2) {
            throw new Error(
              guard.stderr.trim() ||
                "code-generation requires an approved plan before workspace mutation",
            );
          }
        }
      }

      if (input.tool === "task") {
        const target =
          (args.subagent_type as string) ?? (args.agent as string) ?? "";
        if (target === "aidlc-developer-agent") {
          const guard = await runCore(
            "aidlc-plan-approval-guard.ts",
            {
              hook_event_name: "PreToolUse",
              tool_name: "Task",
              tool_input: {
                subagent_type: target,
                prompt: [(args.prompt as string) ?? "", (args.description as string) ?? ""]
                  .filter((t) => t.length > 0)
                  .join("\n"),
              },
              session_id: await owningSession(input.sessionID),
              cwd: directory,
            },
            directory,
          );
          if (guard.code === 2) {
            throw new Error(
              guard.stderr.trim() ||
                "code-generation requires an approved plan before dispatching the developer agent",
            );
          }
        }
      }

      const calls = reviewerCalls(input.tool, args);
      if (calls.length === 0) return;

      const agent = namedAgent;
      const identity =
        agent
          ? { agent_type: agent }
          : (await isMainSession(input.sessionID))
            ? null
            : { scoped_registration: true };
      if (identity === null) return;

      for (const call of calls) {
        const result = await runCore(
          "aidlc-reviewer-scope.ts",
          {
            hook_event_name: "PreToolUse",
            session_id: await owningSession(input.sessionID),
            tool_name: call.toolName,
            tool_input: call.toolInput,
            cwd: directory,
            ...identity,
          },
          directory,
        );
        if (result.code === 2) {
          throw new Error(result.stderr.trim() || "reviewer read-scope refused this tool call");
        }
      }
    },

    "tool.execute.after": async (
      input: {
        tool: string;
        sessionID: string;
        callID: string;
        args: Record<string, unknown>;
      },
      output?: { output?: string },
    ) => {
      const { tool, args } = input;
      if (tool === "write" || tool === "edit" || tool === "apply_patch") {
        const paths =
          tool === "apply_patch"
            ? applyPatchPaths(args)
            : [((args.filePath as string) ?? (args.path as string) ?? "")];
        for (const filePath of paths) {
          if (!filePath) continue;
          const absolutePath = isAbsolute(filePath) ? filePath : join(directory, filePath);
          const payload = {
            hook_event_name: "PostToolUse",
            tool_name: "Write",
            tool_input: { file_path: absolutePath },
            // The process names only the chat that started last; the write is its own chat's.
            session_id: await owningSessionOrNone(input.sessionID),
          };
          // audit THEN sensors, mirroring the Claude settings.json order.
          const audit = await runCore("aidlc-write-audit-log.ts", payload, directory);
          await showRelayToast(audit.stdout, "info");
          await runCore("aidlc-run-sensors.ts", payload, directory);
        }
        return;
      }
      if (tool === "bash") {
        const payload = {
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_input: { command: (args.command as string) ?? "" },
          session_id: await owningSessionOrNone(input.sessionID),
          tool_response: output?.output ?? "",
        };
        const result = await runCore("aidlc-rebuild-stage-graph.ts", payload, directory);
        await showRelayToast(result.stdout);
        handModelNote(result.stdout, output);
        return;
      }
      if (tool === "todowrite") {
        // The core hook keys on Claude's TaskUpdate in_progress transition;
        // map the first in-progress todo's content onto activeForm.
        const todos = (args.todos as Array<{ content?: string; status?: string }>) ?? [];
        const active = todos.find((t) => t.status === "in_progress");
        if (!active?.content) return;
        await runCore(
          "aidlc-sync-workflow-state.ts",
          {
            hook_event_name: "PostToolUse",
            tool_name: "TaskUpdate",
            tool_input: { status: "in_progress", activeForm: active.content },
            session_id: await owningSessionOrNone(input.sessionID),
          },
          directory,
        );
        return;
      }
      if (tool === "task") {
        await runCore(
          "aidlc-log-subagent.ts",
          {
            hook_event_name: "SubagentStop",
            session_id: await owningSessionOrNone(input.sessionID),
            agent_type:
              (args.subagent_type as string) ?? (args.agent as string) ?? "unknown",
            agent_id: input.callID,
          },
          directory,
        );
      }
    },

    "experimental.session.compacting": async (input: { sessionID: string }) => {
      // A child's compaction is recorded for the chat that owns it: a child's own
      // id is no chat of its own.
      await runCore(
        "aidlc-validate-state.ts",
        { hook_event_name: "PreCompact", session_id: await owningSessionOrNone(input.sessionID) },
        directory,
      );
    },

    event: async ({ event }: { event: { type: string; properties?: Record<string, unknown> } }) => {
      if (event.type === "session.error") {
        const sessionID = (event.properties?.sessionID as string) ?? "";
        const error = event.properties?.error as { name?: unknown } | undefined;
        if (sessionID && error?.name === "MessageAbortedError") interrupted.add(sessionID);
        return;
      }
      if (event.type === "permission.replied") {
        const sessionID = (event.properties?.sessionID as string) ?? "";
        // opencode 1.18 names the answer `reply`; earlier releases `response`.
        const answer = event.properties?.reply ?? event.properties?.response;
        if (!sessionID || answer !== "reject") return;
        // A Reject in a helper's session stops the person's turn too.
        try {
          interrupted.add(await owningSession(sessionID));
        } catch {
          rejectedUnowned = true;
        }
        return;
      }
      if (event.type !== "session.idle") return;
      const sessionID = (event.properties?.sessionID as string) ?? "";
      if (interrupted.has(sessionID) || rejectedUnowned) return;
      // A workflow can be created during the first turn, after session-start saw
      // no state. Let the core Stop hook's own state-file guard decide.
      if (!sessionID || !sawHumanTurn.has(sessionID)) return;
      if (!(await isMainSession(sessionID))) return;
      if (idleInFlight.has(sessionID)) return;
      idleInFlight.add(sessionID);
      // opencode provides no stop_hook_active flag and no transcript, so the
      // core hook's run-mode-aware no-progress ceiling is the loop guard here
      // (same degradation profile as Kiro). The absent transcript does not make
      // the conversational carve-out inert: the core hook falls back to the
      // `.aidlc-engine/human-turn` / `.aidlc-engine/engine-touch` mtime comparison, and the
      // chat.message arm's aidlc-record-human-turn.ts forward writes the former.
      let nudgeReason: string | null = null;
      try {
        const res = await runCore(
          "aidlc-continue-workflow.ts",
          {
            hook_event_name: "Stop",
            stop_hook_active: false,
            session_id: sessionID,
          },
          directory,
        );
        try {
          const parsed = JSON.parse(res.stdout) as { decision?: string; reason?: string };
          if (parsed.decision === "block" && parsed.reason) {
            nudgeReason = parsed.reason;
          }
        } catch {
          /* no/unparseable output → allow the continue-workflow (advisory) */
        }
      } finally {
        idleInFlight.delete(sessionID);
      }
      // Release serialization before the prompt: OpenCode may synchronously
      // deliver the continuation's next idle while this promise is pending.
      if (nudgeReason) {
        // Synthetic: the agent reads it, the person's chat does not show it.
        const id = `prt_${randomUUID()}`;
        ownNudgeParts.add(id);
        await client.session.prompt({
          path: { id: sessionID },
          body: { parts: [{ id, type: "text", text: nudgeReason, synthetic: true }] },
        });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// OpenCode 2 entry point.
//
// OpenCode 2 ignores V1 plugin functions: it reads `id` + `setup(ctx)` from the
// default export and registers hooks on the context's domains. Rather than
// fork the hook logic, setup() builds the V1 hook map above over a small
// client shim and forwards each V2 hook or event to the V1 hook it replaces
// (live-verified on opencode 2.0.24):
//
//   V2 moment                                  → V1 hook driven
//   ------------------------------------------------------------------------
//   session.hook("prompt")                     → chat.message
//   tool.hook("execute.before")                → tool.execute.before
//   tool.hook("execute.after")                 → tool.execute.after
//   session.hook("compaction")                 → experimental.session.compacting
//   event session.execution.succeeded          → event session.idle
//   event session.execution.interrupted        → event session.error (aborted)
//   event permission.replied                   → event permission.replied
//   shell.hook("create.before")                → shell.env
//
// V2's shell event carries the command's env but no session, so the shell
// tool's execute.before (which names the session and fires first) records it
// per command, and create.before consumes it. A command typed in opencode's
// own terminal has no tool call ahead of it and names no chat, as on V1.
//
// V2 renames built-in tools (shell, subagent, patch); toV1Tool maps them back
// so the hook map keeps one vocabulary. The nudge is sent with
// session.synthetic, which V2 never routes through the prompt hook, so it can
// never be recorded as a human turn.
//
// Degradations vs the V1 path (documented in docs/guide/harnesses/opencode.md):
//   - V2 has no todo tool, so aidlc-sync-workflow-state.ts (todowrite) never
//     runs; workflow state is still advanced by the engine's own commands.
//   - V2 has no command.execute.before: the person's chat shows the /aidlc
//     template. The prompt hook gets it expanded, so typedAidlcArguments
//     reads what they typed back out of it and the turn records that line.
//   - There is no TUI toast channel; the conductor skill still prints the
//     engine-error relay message verbatim.
//   - The shell setting is not exposed, so the bash boundary reads commands
//     in the platform's default shell dialect.
// ---------------------------------------------------------------------------

/** A V2 hook callback; each registration narrows `event` to the shape it reads. */
export type V2HookCallback = (event: never) => Promise<void> | void;

/** The subset of the OpenCode 2 plugin context this adapter uses. */
export type V2PluginContext = {
  location: { directory: string };
  session: {
    get(input: { sessionID: string }): Promise<{ parentID?: string } | undefined>;
    synthetic(input: { sessionID: string; text: string }): Promise<unknown>;
    hook(name: string, callback: V2HookCallback): Promise<unknown>;
  };
  tool: {
    hook(name: string, callback: V2HookCallback): Promise<unknown>;
  };
  /** Absent on hosts older than the shell domain; the override is then skipped. */
  shell?: {
    hook(name: string, callback: V2HookCallback): Promise<unknown>;
  };
  event: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<{ type: string; data?: Record<string, unknown> }>;
  };
  /** The host's own version, which tells 2.0 to 2.2 from 2.3 and later. */
  app?: { version?: string };
};

/** Unit-test seams for the V2 entry point (production passes none). */
export type V2SetupOptions = Pick<PluginInput, "aidlcEntrypoints" | "aidlcCommand" | "platform">;

const V2_TOOL_NAMES: Record<string, string> = {
  shell: "bash",
  subagent: "task",
  patch: "apply_patch",
};

function toV1Tool(tool: string): string {
  return V2_TOOL_NAMES[tool] ?? tool;
}

/** A session's busy period ending, however it ended. */
const SESSION_ENDS = new Set(["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"]);

/** The text a V2 tool result carries, as V1's string `output`. */
function v2ToolOutput(result: unknown): string {
  const r = result as { output?: { output?: unknown }; content?: Array<{ type?: string; text?: string }> };
  if (typeof r?.output?.output === "string") return r.output.output;
  return (r?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

type V1Hooks = Awaited<ReturnType<typeof createV1Adapter>>;

// What the person typed after /aidlc, read back from the expanded template
// OpenCode 2 hands the prompt hook: the installed command file's text before
// $ARGUMENTS, then their words, then the skill text its shell line prints. Null
// for any other prompt, or when the command file cannot be read.
function typedAidlcArguments(text: string, directory: string): string | null {
  let file: string;
  try {
    file = readFileSync(join(directory, ".opencode", "command", "aidlc.md"), "utf-8").replace(/\r\n/g, "\n");
  } catch {
    return null;
  }
  const frontmatterEnd = file.startsWith("---\n") ? file.indexOf("\n---\n", 4) : -1;
  const body = frontmatterEnd < 0 ? file : file.slice(frontmatterEnd + "\n---\n".length);
  const at = body.indexOf("$ARGUMENTS");
  const prompt = text.replace(/\r\n/g, "\n");
  if (at <= 0 || !prompt.startsWith(body.slice(0, at))) return null;
  const rest = prompt.slice(at);
  const skill = rest.indexOf("\n\n---\nname: aidlc\n");
  const end = skill >= 0 ? skill : rest.indexOf("\n\n");
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * Wire the V1 hook map onto an OpenCode 2 context. Returns the cleanup that
 * stops the event subscription. Reached through the default export's setup().
 */
async function setupV2(
  ctx: V2PluginContext,
  options: V2SetupOptions = {},
): Promise<() => void> {
  // Parents learned from session.created, so a child is known even before a
  // session lookup answers.
  const parents = new Map<string, string | null>();
  const client: PluginInput["client"] = {
    session: {
      get: async ({ path }) => {
        const known = parents.get(path.id);
        if (known !== undefined) return { data: known ? { parentID: known } : {} };
        const info = await ctx.session.get({ sessionID: path.id });
        if (!info) return {};
        return { data: info.parentID ? { parentID: info.parentID } : {} };
      },
      prompt: async ({ path, body }) => {
        const text = body.parts.map((p) => p.text).join("\n");
        return ctx.session.synthetic({ sessionID: path.id, text });
      },
    },
  };
  // Sessions of shell tool calls waiting for their shell, oldest first per command.
  const pendingShells = new Map<string, Array<{ callID: string; sessionID: string }>>();
  const takePendingShell = (command: string): string | undefined => {
    const queue = pendingShells.get(command);
    const entry = queue?.shift();
    if (queue && queue.length === 0) pendingShells.delete(command);
    return entry?.sessionID;
  };
  const dropPendingShell = (command: string, callID: string): void => {
    const queue = pendingShells.get(command);
    const at = queue?.findIndex((e) => e.callID === callID) ?? -1;
    if (queue && at >= 0) queue.splice(at, 1);
    if (queue && queue.length === 0) pendingShells.delete(command);
  };
  // On 2.3 and later a subagent call answers "running" at once and its helper
  // works on in a session of its own, which the conductor would take as done.
  // The call is held until that session ends, so the conductor goes on with the
  // helper's work done and the finish is recorded with what the helper left, as
  // on opencode 1 and in 2.0 to 2.2, where the call returns when the helper
  // ends. There a running answer is a background run somebody chose (the
  // model's `background: true`, or the person moving the work), so it is not
  // held; nor is a helper that is not AI-DLC's. The person's Esc ends a held
  // call: the host interrupts it.
  const holdsHelpers = !/^v?2\.[0-2](\.|$)/.test(ctx.app?.version ?? "");
  // Sessions seen ending since they were last sent work, and the held calls
  // waiting for each.
  const endedSessions = new Set<string>();
  const heldCalls = new Map<string, Array<(ended: boolean) => void>>();
  let unloaded = false;
  const sessionEnded = (sessionID: string): void => {
    endedSessions.add(sessionID);
    for (const release of heldCalls.get(sessionID) ?? []) release(true);
    heldCalls.delete(sessionID);
  };
  const runningHelper = (input: Record<string, unknown>, result: unknown): string | null => {
    const agent = input.agent ?? input.subagent_type;
    if (!holdsHelpers || unloaded || typeof agent !== "string") return null;
    if (!agent.startsWith("aidlc-") || !agent.endsWith("-agent")) return null;
    const r = result as { metadata?: unknown; output?: unknown } | undefined;
    for (const answer of [r?.metadata, r?.output]) {
      const { status, sessionID } = (answer ?? {}) as { status?: unknown; sessionID?: unknown };
      if (status === "running" && typeof sessionID === "string" && sessionID !== "") return sessionID;
    }
    return null;
  };
  /** True once the helper's session has ended; false when the plugin unloads first. */
  const helperEnd = (sessionID: string): Promise<boolean> => {
    if (endedSessions.has(sessionID)) return Promise.resolve(true);
    return new Promise((resolve) => heldCalls.set(sessionID, [...(heldCalls.get(sessionID) ?? []), resolve]));
  };
  const hooks: V1Hooks = await createV1Adapter({
    client,
    directory: ctx.location.directory,
    ...options,
  });

  await ctx.session.hook("prompt", async (event: {
    sessionID: string;
    prompt: { text?: string };
  }) => {
    const text = event.prompt?.text ?? "";
    const parts: ChatPart[] = [{ type: "text", text }];
    const args = typedAidlcArguments(text, ctx.location.directory);
    if (args !== null) {
      await hooks["command.execute.before"]({ command: "aidlc", sessionID: event.sessionID, arguments: args }, { parts });
    }
    await hooks["chat.message"]({ sessionID: event.sessionID }, { parts });
  });

  await ctx.tool.hook("execute.before", async (event: {
    tool: string;
    sessionID: string;
    id: string;
    agent?: string;
    input: Record<string, unknown>;
  }) => {
    // A follow-up to a helper starts a new round of its work: its last end is not this one.
    const followUp = event.input?.sessionID;
    if (event.tool === "subagent" && typeof followUp === "string") endedSessions.delete(followUp);
    const output = { args: event.input ?? {} };
    await hooks["tool.execute.before"](
      { tool: toV1Tool(event.tool), sessionID: event.sessionID, callID: event.id, agent: event.agent },
      output,
    );
    if (output.args !== event.input) event.input = output.args;
    const command = output.args?.command;
    if (event.tool === "shell" && typeof command === "string") {
      const queue = pendingShells.get(command) ?? [];
      queue.push({ callID: event.id, sessionID: event.sessionID });
      pendingShells.set(command, queue);
    }
  });

  await ctx.tool.hook("execute.after", async (event: {
    tool: string;
    sessionID: string;
    id: string;
    input: Record<string, unknown>;
    status: "completed" | "error";
    result?: unknown;
  }) => {
    const tool = toV1Tool(event.tool);
    // A shell call that never reached a shell must not name the next one.
    if (event.tool === "shell" && typeof event.input?.command === "string") {
      dropPendingShell(event.input.command, event.id);
    }
    // A failed write changed nothing to audit; a failed subagent still ended.
    if (event.status !== "completed" && tool !== "task") return;
    const helper = tool === "task" && event.status === "completed" ? runningHelper(event.input ?? {}, event.result) : null;
    // Unloaded before the helper was seen ending: its finish is not known, so none is recorded.
    if (helper !== null && !(await helperEnd(helper))) return;
    await hooks["tool.execute.after"](
      { tool, sessionID: event.sessionID, callID: event.id, args: event.input ?? {} },
      { output: v2ToolOutput(event.result) },
    );
  });

  await ctx.shell?.hook("create.before", async (event: {
    command: string;
    cwd: string;
    env: Record<string, string>;
  }) => {
    const sessionID = takePendingShell(event.command);
    if (!sessionID || !event.env) return;
    await hooks["shell.env"]({ cwd: event.cwd, sessionID }, { env: event.env });
  });

  await ctx.session.hook("compaction", async (event: { sessionID: string }) => {
    await hooks["experimental.session.compacting"]({ sessionID: event.sessionID });
  });

  const controller = new AbortController();
  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
        const data = ev.data ?? {};
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (!sessionID) continue;
        if (SESSION_ENDS.has(ev.type)) sessionEnded(sessionID);
        if (ev.type === "session.created") {
          parents.set(sessionID, typeof data.parentID === "string" ? data.parentID : null);
        } else if (ev.type === "session.execution.succeeded") {
          await hooks.event({ event: { type: "session.idle", properties: { sessionID } } });
        } else if (ev.type === "session.execution.interrupted") {
          await hooks.event({
            event: { type: "session.error", properties: { sessionID, error: { name: "MessageAbortedError" } } },
          });
        } else if (ev.type === "permission.replied") {
          await hooks.event({ event: { type: "permission.replied", properties: { sessionID, reply: data.reply } } });
        }
      }
    } catch {
      /* the stream ends when the plugin unloads */
    } finally {
      // No helper end can be seen now: held calls go, and later ones are not held.
      unloaded = true;
      for (const releases of heldCalls.values()) for (const release of releases) release(false);
      heldCalls.clear();
    }
  })();
  return () => controller.abort();
}

// One default export serves both hosts: OpenCode 1 (1.18.29+) calls server(),
// OpenCode 2 calls setup(). OpenCode 1.18 also calls setup() with a partial
// context that has no tool or session domain; setup() returns early there so
// the V1 hooks never run twice.
export default {
  id: "aidlc",
  // `options` is a unit-test seam; OpenCode passes only the context.
  async setup(ctx: V2PluginContext, options?: V2SetupOptions): Promise<(() => void) | undefined> {
    if (typeof ctx?.tool?.hook !== "function" || typeof ctx?.session?.hook !== "function") return undefined;
    return setupV2(ctx, options);
  },
  server: createV1Adapter,
};
