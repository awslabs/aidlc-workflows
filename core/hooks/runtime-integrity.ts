// Defense in depth for harness-owned runtime records and hooks, not a sandbox.
// Hooks and tool calls run as the same user, so an agent with unrestricted
// execution can always find a path around a lexical check. The outer boundary
// is the harness's permission model and the person's review of what the agent
// runs. This check runs before fence decisions; no Guard Policy word, lowered
// fence, or presence bypass turns it off.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ClaudeCodeHookInput } from "../tools/aidlc-lib.ts";
import { RECORDABLE_PROJECT_BYPASSES } from "../tools/aidlc-settings.ts";
import {
  isCompiledModuleUrl,
  resolveHarnessRoot,
  runtimeHarnessDir,
  runtimeProjectDir,
} from "../tools/aidlc-runtime-paths.ts";
import {
  heredocAt,
  heredocPipeline,
  shellCommandInvocationDetails,
  shellDirectoryChanges,
  shellHomes,
  shellPatchPaths,
  shellWriteTargets,
  writeTargets,
} from "./review-freeze-command.ts";

// Session records (`aidlc/.aidlc-engine/sessions/`, and `aidlc/.aidlc-sessions/`
// where an earlier release kept them), Plan Approval records, and the words the
// human-turn hook keeps for a stage gate (`<record>/.aidlc-engine/gate-words/`,
// the Feedback a Request Changes records as the person's own). Only the hooks
// and the engine write them; the rest of `.aidlc-engine/` stays writable, the
// request files the agent writes for `next --request-file` included. Case-insensitive, like
// AUDIT_TRAIL_PATH, because Windows resolves any casing to the same record.
const RUNTIME_RECORD_PATH = /(?:^|[\\/])\.(?:aidlc-sessions|aidlc-plan-approval|aidlc-engine[\\/]+(?:gate-words|sessions))(?:[\\/]|$)/i;
const RUNTIME_RECORD_MENTION = /(?:^|[\\/'"`\s])\.(?:aidlc-sessions|aidlc-plan-approval|aidlc-engine[\\/]+(?:gate-words|sessions))(?=[\\/'"`\s]|$)/i;
// The audit trail: per-intent shards under `aidlc/spaces/<space>/intents/<record>/audit/`,
// a claimed team Unit's local record under `<record>/.aidlc-engine/audit/`, and the
// bare space shard directory `aidlc/spaces/<space>/intents/audit/` (see
// auditFilePath in aidlc-record-core.ts). Worktree mirrors repeat the same relative layout
// under the worktree root. Every row is appended by an owning tool or hook through
// appendAuditBlockAtPath; a direct write from the model's tools would let prose forge
// or damage evidence, so it is refused regardless of fences. The match is anchored on
// the workspace layout, never on a bare `audit` segment, so a project's own
// `src/audit/` is untouched; it is case-insensitive and accepts either separator so
// Windows spellings classify like POSIX ones.
const AUDIT_TRAIL_PATH =
  /(?:^|[\\/])aidlc[\\/]spaces[\\/][^\\/]+[\\/]intents[\\/](?:[^\\/]+[\\/])?(?:\.aidlc-engine[\\/])?audit(?:[\\/]|$)/i;
const HOOK_FILE = /(?:^|[\\/])hooks[\\/]aidlc-[a-z-]+\.ts$|(?:^|[\\/])aidlc-(?:kiro|codex|copilot|cursor)-adapter\.ts$/;
const HOOK_MODULE = /(?:^|[\\/])(?:hooks[\\/]aidlc-[a-z-]+|aidlc-(?:record-human-turn|guard-switch))(?:\.ts)?$/;
// The variables that carry AI-DLC's authority or turn a guard off: the session
// and presence overrides (Codex's thread id is one), the direct state and audit authorities, the
// human-turn token, and every recordable bypass. Only the person sets them,
// outside the agent. A terminal can set one many ways, so each is recognized:
// POSIX assignments and builtins, PowerShell's env: drive, .NET calls, and
// hashtables, and cmd's set and setx, in any letter case because Windows
// names ignore case.
const HARNESS_CONTROL_NAME = `(?:${[
  "AIDLC_SESSION_OVERRIDE",
  "AIDLC_SESSION_OVERRIDE_SOURCE",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "AIDLC_UNATTENDED",
  "AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS",
  "AIDLC_STATE_TRANSITION_OWNER",
  "AIDLC_ALLOW_DIRECT_AUDIT_EVENTS",
  "AIDLC_INTERNAL_HUMAN_TURN_TOKEN",
  "AIDLC_SKIP_REVIEWER_GATE_GUARD",
  ...RECORDABLE_PROJECT_BYPASSES,
].join("|")})`;
const HARNESS_CONTROL_ASSIGNMENTS = [
  // NAME=1, set NAME=1, $env:NAME = 1, ${env:NAME} += 1, ${NAME:=1}, @{ "NAME" = 1 }
  `\\b${HARNESS_CONTROL_NAME}\\b['"]?[;\\]]?\\s*(?:[-+*/%:]|\\?\\?)?=(?!=)`,
  // read NAME, printf -v NAME, export NAME, declare NAME, and their kin,
  // however the word is reached (${x:-read} runs read too), but not a --local
  // flag or a path segment such as AppData\Local
  `(?<!--)(?<![\\w.~:-][\\\\/])\\b(?:read|export|declare|typeset|local|readonly|mapfile|readarray|printf\\s+-v)\\b[^\\n;&|]*\\b${HARNESS_CONTROL_NAME}\\b`,
  // Set-Item env:NAME, New-Item -Name NAME, Rename-Item -NewName NAME
  `(?:^|[^$\\w;])env:[\\\\/]*${HARNESS_CONTROL_NAME}\\b`,
  `-(?:new)?name[\\s:'"]+${HARNESS_CONTROL_NAME}\\b`,
  // [Environment]::SetEnvironmentVariable("NAME", ...), $psi.Environment.Add("NAME", ...)
  `(?:SetEnvironmentVariable|\\.Add)[\\s;('"]*${HARNESS_CONTROL_NAME}\\b`,
  // setx NAME 1, which every later terminal inherits
  `\\bsetx(?:\\.exe)?\\b[^\\n]*\\b${HARNESS_CONTROL_NAME}\\b`,
].map((source) => new RegExp(source, "i"));
const SCRIPT_EXTENSION = /\.(?:ts|js|mjs|cjs|sh|py)$/;
const PROSE_EXTENSION = /\.(?:md|markdown|mdown|txt|rst|adoc|asciidoc)$/i;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_EXECUTION_DEPTH = 32;
const MODULE_OPTION = /^(?:--(?:require|import|preload|loader|experimental-loader)(?:=(.*))?|-r(.*))$/;
const DATA_OPTION = /^(?:--cwd|--config|--conditions|--env-file)$/;
// These shipped entrypoints legitimately load hook helpers or perform runtime
// maintenance. Their paths are also protected from direct tool-call mutation.
// Other scripts do not gain trust from being placed in a harness directory.
const TRUSTED_RUNTIME_ENTRYPOINTS = new Set([
  "aidlc.ts",
  "aidlc-lib.ts",
  "aidlc-utility.ts",
  "aidlc-orchestrate.ts",
  "aidlc-plugin-validate.ts",
  "aidlc-init.ts",
  "aidlc-runtime.ts",
  "aidlc-update.ts",
]);

interface SourceToken {
  kind: "word" | "string" | "group" | "symbol" | "regexp" | "api";
  text: string;
  start: number;
  end: number;
  value?: string;
  children?: SourceToken[];
}

function decodeLiteral(raw: string): string {
  return raw.replace(/\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r?\n|[\s\S])/g, (escaped) => {
    if (escaped[1] === "\n" || escaped[1] === "\r") return "";
    const hex = escaped.startsWith("\\u{") ? escaped.slice(3, -1)
      : /^[\\][ux]/.test(escaped) ? escaped.slice(2) : null;
    if (hex !== null) {
      const point = Number.parseInt(hex, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : escaped;
    }
    return ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" } as Record<string, string>)[escaped[1]] ?? escaped[1];
  });
}

// This is a lexer for the recognized execution sites, not a JS/Python runtime.
// Comments, regex bodies and strings are opaque. Template interpolations are
// code; literal values are opened only by import/require or an execution sink.
// Groups use an explicit stack so large nested data fixtures need no recursion.
function sourceTokens(source: string, python: boolean): SourceToken[] {
  let index = 0;
  const read = (stop = ""): SourceToken[] => {
    const root: SourceToken[] = [];
    const frames: SourceToken[][] = [root];
    const groups: SourceToken[] = [];
    while (index < source.length) {
      const tokens = frames[frames.length - 1];
      const start = index;
      const ch = source[index];
      if (/\s/.test(ch)) { index++; continue; }
      if ((!python && source.startsWith("//", index)) ||
        (ch === "#" && (python || groups.length === 0 &&
          /^\s*$/.test(source.slice(source.lastIndexOf("\n", index - 1) + 1, index))))) {
        const end = /[\r\n\u2028\u2029]/.exec(source.slice(index));
        index = end ? index + end.index : source.length;
        continue;
      }
      if (!python && source.startsWith("/*", index)) {
        const end = source.indexOf("*/", index + 2);
        index = end < 0 ? source.length : end + 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        const delimiter = python && source.startsWith(ch.repeat(3), index) ? ch.repeat(3) : ch;
        index += delimiter.length;
        let raw = "";
        let dynamic = false;
        const children: SourceToken[] = [];
        while (index < source.length && !source.startsWith(delimiter, index)) {
          if (source[index] === "\\") {
            raw += source.slice(index, index + 2);
            index += 2;
          } else if (ch === "`" && source.startsWith("${", index)) {
            dynamic = true;
            index += 2;
            children.push(...read("}"));
          } else {
            raw += source[index++];
          }
        }
        index = Math.min(source.length, index + delimiter.length);
        tokens.push({ kind: "string", text: source.slice(start, index), start, end: index,
          ...(dynamic ? {} : { value: decodeLiteral(raw) }), ...(children.length ? { children } : {}) });
        continue;
      }
      if ("([{".includes(ch)) {
        const children: SourceToken[] = [];
        const group: SourceToken = { kind: "group", text: ch, start, end: source.length, children };
        tokens.push(group);
        groups.push(group);
        frames.push(children);
        index++;
        continue;
      }
      if (")]}".includes(ch)) {
        index++;
        if (frames.length === 1 && ch === stop) return root;
        const group = groups[groups.length - 1];
        if (group && ")]}"["([{".indexOf(group.text)] === ch) {
          group.end = index;
          groups.pop();
          frames.pop();
        } else tokens.push({ kind: "symbol", text: ch, start, end: index });
        continue;
      }
      const previous = tokens[tokens.length - 1];
      if (!python && ch === "/" && (!previous ||
        previous.kind === "symbol" && "=,:;!?&|+-*".includes(previous.text) ||
        previous.kind === "word" && /^(?:return|throw|case|yield|await)$/.test(previous.text))) {
        index++;
        let bracket = false;
        while (index < source.length) {
          const current = source[index++];
          if (current === "\\") { index++; continue; }
          if (current === "[") bracket = true;
          if (current === "]") bracket = false;
          if (current === "/" && !bracket) break;
          if (/[\r\n\u2028\u2029]/.test(current)) break;
        }
        while (/[a-z]/i.test(source[index] ?? "") && index < source.length) index++;
        tokens.push({ kind: "regexp", text: source.slice(start, index), start, end: index });
        continue;
      }
      const word = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/.exec(source.slice(index));
      index += word?.[0].length ?? 1;
      tokens.push({ kind: word ? "word" : "symbol", text: source.slice(start, index), start, end: index });
    }
    return root;
  };
  return read();
}

function argumentParts(tokens: SourceToken[]): SourceToken[][] {
  const parts: SourceToken[][] = [[]];
  for (const token of tokens) {
    if (token.text === "," && token.kind === "symbol") parts.push([]);
    else parts[parts.length - 1].push(token);
  }
  return parts;
}

type SourceBindings = ReadonlyMap<string, SourceToken[]>;

function apiToken(name: string): SourceToken {
  return { kind: "api", text: name, start: 0, end: 0 };
}

function globalBindings(python: boolean): Map<string, SourceToken[]> {
  const globals: Record<string, string> = python
    ? { eval: "py:eval", exec: "py:exec", __import__: "py:__import__" }
    : { Bun: "bun", Deno: "deno", eval: "js:eval", Function: "js:Function",
      require: "js:require", process: "node:process", globalThis: "js:global", global: "js:global" };
  return new Map(Object.entries(globals).map(([name, api]) => [name, [apiToken(api)]]));
}

function moduleApi(name: string | undefined, python: boolean): string | undefined {
  if (!name) return undefined;
  if (python) return ["subprocess", "os", "builtins"].includes(name) ? `py:${name}` : undefined;
  const module = name.replace(/^node:/, "");
  return ["child_process", "vm", "process", "module"].includes(module) ? `node:${module}`
    : name === "bun" ? "bun" : undefined;
}

const API_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  bun: ["spawn", "spawnSync"],
  deno: ["run", "Command"],
  "node:child_process": ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync"],
  "node:vm": ["runInThisContext", "runInNewContext", "runInContext", "Script", "compileFunction"],
  "node:process": ["execPath"],
  "node:module": ["createRequire"],
  "py:subprocess": ["run", "call", "Popen", "check_call", "check_output"],
  "py:os": ["system", "popen"],
};

function apiMember(api: string | undefined, member: string, bindings: SourceBindings): string | undefined {
  if (!api) return undefined;
  if (api === "js:global") {
    return bindings.has(`@global:${member}`) ? undefined
      : globalBindings(false).get(member)?.[0]?.text;
  }
  if (api === "py:builtins" && ["eval", "exec", "__import__"].includes(member)) return `py:${member}`;
  if (member === "default" && api.startsWith("node:")) return api;
  if (API_MEMBERS[api]?.includes(member)) {
    const method = `${api}.${member}`;
    return bindings.has(`@member:${method}`) ? undefined : method;
  }
  if (["call", "apply", "bind"].includes(member) &&
    (/^(?:js:(?:eval|Function|require)|py:(?:eval|exec|__import__))$/.test(api) ||
      Object.entries(API_MEMBERS).some(([module, members]) => members.some((name) => api === `${module}.${name}`)))) {
    return `${api}.${member}`;
  }
  return undefined;
}

// Resolve only literal, statically bound API references. A familiar property
// name on an arbitrary receiver is not proof that it executes code.
function apiReference(tokens: SourceToken[], bindings: SourceBindings, python: boolean, depth = 0): string | undefined {
  if (depth > MAX_EXECUTION_DEPTH || tokens.length === 0) return undefined;
  let index = 0;
  const awaited = tokens[0].text === "await";
  if (awaited) index++;
  const first = tokens[index++];
  if (!first) return undefined;
  let api: string | undefined;
  let dynamicImport = false;
  if (first.kind === "api") api = first.text;
  else if (first.kind === "word") {
    if (awaited && first.text === "import" && !python) dynamicImport = true;
    else if (bindings.has(first.text)) api = apiReference(bindings.get(first.text) ?? [], bindings, python, depth + 1);
    else {
      const [root, ...members] = first.text.split(".");
      api = apiReference(bindings.get(root) ?? [], bindings, python, depth + 1);
      for (const member of members) api = apiMember(api, member, bindings);
    }
  } else if (first.text === "(") {
    const parts = argumentParts(first.children ?? []);
    api = apiReference(parts[parts.length - 1], bindings, python, depth + 1);
  }
  while (index < tokens.length) {
    const token = tokens[index++];
    if (token.text === "." && tokens[index]?.kind === "word") {
      for (const member of tokens[index++].text.split(".")) api = apiMember(api, member, bindings);
    } else if (token.text === "[") {
      const member = literal(token.children ?? [], bindings);
      api = member === undefined ? undefined : apiMember(api, member, bindings);
    } else if (token.text === "(") {
      const parts = argumentParts(token.children ?? []);
      if (dynamicImport || api === "js:require" || api === "py:__import__") {
        api = moduleApi(literal(parts[0], bindings), api === "py:__import__");
        dynamicImport = false;
      } else if (api === "node:module.createRequire") api = "js:require";
      else if (api?.endsWith(".bind")) api = api.slice(0, -".bind".length);
      else return undefined;
    } else return undefined;
  }
  return api;
}

function referenceStart(tokens: SourceToken[], end: number): number {
  let start = end;
  while (start > 0) {
    if (tokens[start - 1].text === "." && start > 1) start -= 2;
    else if ((tokens[start].text === "(" || tokens[start].text === "[") &&
      (tokens[start - 1].kind === "word" || tokens[start - 1].kind === "group") &&
      !/^(?:return|throw|new|await|if|while|for|switch|catch|function)$/.test(tokens[start - 1].text)) start--;
    else break;
  }
  return start;
}

function statementEnd(tokens: SourceToken[], start: number, source: string): number {
  let end = start;
  while (end < tokens.length) {
    if (tokens[end].text === ";") break;
    if (end > start && /[\r\n\u2028\u2029]/.test(source.slice(tokens[end - 1].end, tokens[end].start))) break;
    end++;
  }
  return end;
}

function importStatementEnd(tokens: SourceToken[], start: number, source: string, python: boolean): number {
  if (python) return statementEnd(tokens, start, source);
  if (tokens[start + 1]?.kind === "string") return start + 2;
  for (let end = start + 1; end < tokens.length && tokens[end].text !== ";"; end++) {
    if (tokens[end].text === "from" && tokens[end + 1]?.kind === "string") return end + 2;
  }
  return statementEnd(tokens, start, source);
}

function typeOnlyImport(tokens: SourceToken[], start: number): boolean {
  return tokens[start + 1]?.text === "type" && !["from", ","].includes(tokens[start + 2]?.text ?? "");
}

function bindPattern(pattern: SourceToken[], value: SourceToken[], bindings: Map<string, SourceToken[]>, python: boolean): void {
  if (pattern.length !== 1) return;
  const name = pattern[0];
  const api = apiReference(value, bindings, python);
  if (name.kind === "word") bindings.set(name.text, api ? [apiToken(api)] : boundValue(value, bindings));
  else if (name.text === "{") {
    for (const part of argumentParts(name.children ?? [])) {
      const field = part[0]?.value ?? part[0]?.text;
      const alias = part[1]?.text === ":" ? part[2] : part[0];
      if (!field || alias?.kind !== "word") continue;
      const member = apiMember(api, field, bindings);
      bindings.set(alias.text, member ? [apiToken(member)] : []);
    }
  }
}

function importedBindings(tokens: SourceToken[], start: number, source: string, bindings: Map<string, SourceToken[]>, python: boolean): number {
  const end = importStatementEnd(tokens, start, source, python);
  const statement = tokens.slice(start, end);
  if (python && tokens[start].text === "import") {
    for (const part of argumentParts(statement.slice(1))) {
      const module = moduleApi(part[0]?.text, true);
      const alias = part[1]?.text === "as" ? part[2]?.text : part[0]?.text;
      if (alias) bindings.set(alias, module ? [apiToken(module)] : []);
    }
    return end;
  }
  const from = statement.findIndex((token) => token.text === (python ? "import" : "from"));
  if (from < 0) return start;
  const module = moduleApi(python ? statement[1]?.text : literal(statement.slice(from + 1)), python);
  let names = python ? statement.slice(from + 1) : statement.slice(1, from);
  if (!python && typeOnlyImport(tokens, start)) {
    // Type-only imports neither execute the module nor shadow runtime globals.
    return end;
  }
  if (names[0]?.kind === "word" && !python) {
    bindings.set(names[0].text, module ? [apiToken(module)] : []);
    names = names.slice(names[1]?.text === "," ? 2 : 1);
  }
  if (names[0]?.text === "*" && names[1]?.text === "as" && names[2]) {
    bindings.set(names[2].text, module ? [apiToken(module)] : []);
  } else {
    if (names.length === 1 && (names[0].text === "{" || names[0].text === "(")) names = names[0].children ?? [];
    for (const part of argumentParts(names)) {
      const imported = part[0]?.text;
      const alias = part[1]?.text === "as" ? part[2]?.text : imported;
      if (!alias) continue;
      const member = imported === "default" ? module : apiMember(module, imported, bindings);
      bindings.set(alias, member ? [apiToken(member)] : []);
    }
  }
  return end;
}

function localDeclarations(tokens: SourceToken[], bindings: Map<string, SourceToken[]>): void {
  for (let index = 0; index < tokens.length; index++) {
    if (/^(?:const|let|var|function|class|def)$/.test(tokens[index].text)) {
      let pattern = tokens[index + 1];
      if (pattern?.text === "*") pattern = tokens[index + 2];
      if (pattern?.kind === "word") bindings.set(pattern.text, []);
      else if (pattern?.text === "{") bindPattern([pattern], [], bindings, false);
    }
  }
}

function parameterBindings(tokens: SourceToken[], bindings: Map<string, SourceToken[]>): void {
  for (const part of argumentParts(tokens)) {
    const parameter = part.find((token) => token.kind === "word" || token.text === "{");
    if (parameter) bindPattern([parameter], [], bindings, false);
  }
}

function boundValue(tokens: SourceToken[], bindings?: SourceBindings): SourceToken[] {
  const seen = new Set<string>();
  while (tokens.length === 1) {
    const token = tokens[0];
    if (token.text === "(") tokens = token.children ?? [];
    else if (token.kind === "word" && bindings?.has(token.text) && !seen.has(token.text)) {
      seen.add(token.text);
      tokens = bindings.get(token.text) ?? [];
    } else break;
  }
  return tokens;
}

function literal(tokens: SourceToken[], bindings?: SourceBindings): string | undefined {
  tokens = boundValue(tokens, bindings);
  if (tokens.length === 1 && tokens[0].kind === "string") return tokens[0].value;
  return bindings && apiReference(tokens, bindings, false) === "node:process.execPath" ? "bun" : undefined;
}

function arrayLiteral(tokens: SourceToken[], bindings?: SourceBindings): Array<string | undefined> | undefined {
  // Python subprocess also accepts args=[...].
  if (tokens[0]?.text === "args" && tokens[1]?.text === "=") tokens = tokens.slice(2);
  tokens = boundValue(tokens, bindings);
  return tokens.length === 1 && tokens[0].text === "["
    ? argumentParts(tokens[0].children ?? []).filter((part) => part.length > 0).map((part) => literal(part, bindings))
    : undefined;
}

function objectField(tokens: SourceToken[], name: string, bindings?: SourceBindings): SourceToken[] {
  tokens = boundValue(tokens, bindings);
  if (tokens.length !== 1 || tokens[0].text !== "{") return [];
  return argumentParts(tokens[0].children ?? [])
    .find((part) => (part[0]?.value ?? part[0]?.text) === name && part[1]?.text === ":")
    ?.slice(2) ?? [];
}

function executableName(path: string): string {
  return (path.replaceAll("\\", "/").split("/").pop() ?? "").replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
}

function interpreter(name: string): "shell" | "python" | "javascript" | null {
  return /^(?:sh|bash|zsh)$/.test(name) ? "shell"
    : /^python(?:\d+(?:\.\d+)*)?$/.test(name) ? "python"
      : /^(?:bun|node|tsx|deno)$/.test(name) ? "javascript" : null;
}

function protectedInvocation(
  executable: string,
  args: Array<string | undefined>,
  cwd: string,
  depth: number,
): boolean {
  if (depth > MAX_EXECUTION_DEPTH) return false;
  if (HOOK_FILE.test(executable)) return true;
  const name = executableName(executable);
  if (/^aidlc(?:\.ts)?$/.test(name)) {
    // A launcher can drop a `--` right after the script it runs (Bun does), so
    // the dispatcher's own first argument may be the one after it
    // (`bun aidlc.ts -- engine hook ...`). Read that way for every launcher: a
    // binary that keeps the `--` refuses the line itself.
    if (args[0] === "--") args = args.slice(1);
    // Host hooks reach these routes without a tool call; `engine adapter` is the
    // per-harness hook entry, so a model shell running it would mint the human
    // turn the host hook records. Global flags may precede the route. A route
    // word this parser cannot resolve ($A, $(...), a glob, a spawn element that
    // is not a string literal) could expand to either, so it fails closed;
    // routine commands spell their route out.
    const route = args.filter((arg, index) =>
      !/^--(?:json|quiet|no-color|yes|offline|verbose|project-dir)$/.test(arg ?? "") &&
      args[index - 1] !== "--project-dir");
    const computed = (index: number) => {
      if (index >= route.length) return false;
      const word = route[index];
      return word === undefined || !/^[A-Za-z0-9._-]+$/.test(word) || UNRESOLVED_WORD.test(word);
    };
    return computed(0) ||
      route[0] === "engine" && (route[1] === "hook" || route[1] === "adapter" || computed(1)) ||
      // The dispatcher runs its internal human-turn entry only as its first
      // argument (aidlc.ts main); anywhere else, a `next` line's `--` included,
      // the token is a word of the line.
      args[0] === "--internal-aidlc-record-human-turn";
  }
  const kind = interpreter(name);
  if (!kind) return false;
  let inlineMode = false;
  let checkMode = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) return false;
    const inline = kind === "javascript"
      ? /^(?:--(?:eval|print)(?:=(.*))?|-i*(?:pe|ep|e|p)(.*))$/.exec(arg)
      : /^(?:-c(.*)|-[a-z]*c)$/.exec(arg);
    if (inline) {
      const source = arg.startsWith("--") && arg.includes("=")
        ? inline[1] ?? "" : inline[1] || inline[2] || args[++index];
      if (source === undefined) return false;
      if (RUNTIME_RECORD_MENTION.test(source) || (kind === "shell"
        ? protectedShell(source, cwd, depth + 1)
        : protectedContent(source, cwd, depth + 1, kind === "python"))) return true;
      inlineMode = true;
      continue;
    }
    if (kind === "javascript" && name !== "deno" && /^(?:--check|-c)$/.test(arg)) {
      checkMode = true;
      continue;
    }
    const moduleOption = MODULE_OPTION.exec(arg);
    if (moduleOption) {
      const module = moduleOption[1] ?? (moduleOption[2] || args[++index]);
      if (module && (HOOK_MODULE.test(module) || protectedScriptFile(module, cwd, depth + 1, "javascript"))) return true;
      continue;
    }
    if (DATA_OPTION.test(arg)) { index++; continue; }
    if (arg === "run" && /^(?:bun|deno|tsx)$/.test(name)) continue;
    if (arg === "--") {
      if (inlineMode || checkMode) return false;
      const file = args[index + 1];
      return file !== undefined && (protectedInvocation(file, args.slice(index + 2), cwd, depth + 1) ||
        protectedScriptFile(file, cwd, depth + 1, kind));
    }
    if (arg.startsWith("-")) continue;
    if (inlineMode || checkMode) return false;
    return protectedInvocation(arg, args.slice(index + 1), cwd, depth + 1) ||
      protectedScriptFile(arg, cwd, depth + 1, kind);
  }
  return false;
}

function functionScopes(tokens: SourceToken[]): Map<number, { end: number; parameters: SourceToken[]; body: SourceToken[]; loop?: boolean }> {
  const scopes = new Map<number, { end: number; parameters: SourceToken[]; body: SourceToken[]; loop?: boolean }>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.text === "(" && tokens[index + 1]?.text === "{" &&
      !/^(?:if|while|switch|with)$/.test(tokens[index - 1]?.text ?? "")) {
      scopes.set(index + 1, { end: index + 2, parameters: token.children ?? [],
        body: tokens[index + 1].children ?? [], loop: tokens[index - 1]?.text === "for" });
    }
    if (token.text === "=" && tokens[index + 1]?.text === ">" && tokens[index - 1]) {
      const argument = tokens[index - 1];
      const parameters = argument.text === "(" ? argument.children ?? [] : [argument];
      const start = index + 2;
      if (tokens[start]?.text === "{") {
        scopes.set(start, { end: start + 1, parameters, body: tokens[start].children ?? [] });
      } else {
        let end = start;
        while (end < tokens.length && tokens[end].text !== ";" && tokens[end].text !== ",") end++;
        scopes.set(start, { end, parameters, body: tokens.slice(start, end) });
      }
    }
  }
  return scopes;
}

function pythonSuiteEnd(tokens: SourceToken[], start: number, header: SourceToken, source: string): number {
  const lineStart = source.lastIndexOf("\n", header.start - 1) + 1;
  const headerIndent = source.slice(lineStart, header.start).length;
  const headerEnd = source.indexOf("\n", header.start);
  const sameLine = tokens[start]?.start < (headerEnd < 0 ? source.length : headerEnd);
  let end = start;
  while (end < tokens.length) {
    const position = tokens[end].start;
    if (sameLine) {
      if (headerEnd >= 0 && position > headerEnd) break;
    } else {
      const prefix = source.slice(source.lastIndexOf("\n", position - 1) + 1, position);
      if (/^[ \t]*$/.test(prefix) && prefix.length <= headerIndent) break;
    }
    end++;
  }
  return end;
}

function protectedContent(
  value: unknown,
  cwd: string,
  depth = 0,
  python = false,
  inherited?: SourceBindings,
): boolean {
  if (typeof value !== "string" || depth > MAX_EXECUTION_DEPTH) return false;
  const pending = [{ tokens: sourceTokens(value, python), bindings: new Map(inherited ?? globalBindings(python)), localPython: false }];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    const { tokens, bindings } = current;
    if (!python || current.localPython) localDeclarations(tokens, bindings);
    if (current.localPython) {
      for (let index = 0; index < tokens.length; index++) {
        if (tokens[index].kind === "word" && !tokens[index].text.includes(".") && tokens[index + 1]?.text === "=") {
          bindings.set(tokens[index].text, []);
        }
        if (tokens[index].text === "import" || tokens[index].text === "from") {
          const imported = new Map<string, SourceToken[]>();
          importedBindings(tokens, index, value, imported, true);
          for (const name of imported.keys()) bindings.set(name, []);
        }
      }
    }
    // ESM imports are hoisted; require/Python imports bind at their statement.
    if (!python) {
      for (let index = 0; index < tokens.length; index++) {
        if (tokens[index].text === "import" && tokens[index + 1]?.text !== "(") {
          importedBindings(tokens, index, value, bindings, false);
        }
      }
    }
    const scopes = python ? new Map() : functionScopes(tokens);
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      const next = tokens[index + 1];
      const scope = scopes.get(index);
      if (scope) {
        const child = new Map(bindings);
        if (scope.loop) localDeclarations(scope.parameters, child);
        else parameterBindings(scope.parameters, child);
        pending.push({ tokens: scope.body, bindings: child, localPython: false });
        index = scope.end - 1;
        continue;
      }
      if (python && (token.text === "def" || token.text === "class")) {
        if (next?.kind === "word") bindings.set(next.text, []);
        let colon = index + 2;
        while (colon < tokens.length && tokens[colon].text !== ":") colon++;
        if (colon < tokens.length) {
          const child = new Map(bindings);
          if (token.text === "def" && tokens[index + 2]?.text === "(") {
            parameterBindings(tokens[index + 2].children ?? [], child);
          }
          const end = pythonSuiteEnd(tokens, colon + 1, token, value);
          pending.push({ tokens: tokens.slice(colon + 1, end), bindings: child, localPython: token.text === "def" });
          index = end - 1;
          continue;
        }
      }
      if (python && (token.text === "import" || token.text === "from")) {
        index = Math.max(index, importedBindings(tokens, index, value, bindings, true) - 1);
        continue;
      }
      if (!python && (token.text === "import" || token.text === "export") && next?.text !== "(") {
        const end = importStatementEnd(tokens, index, value, false);
        const statement = tokens.slice(index, end);
        const from = statement.findIndex((part) => part.text === "from");
        if (token.text === "import" || from >= 0) {
          const module = literal(from >= 0 ? statement.slice(from + 1) : statement.slice(1), bindings);
          if (module && HOOK_MODULE.test(module) && !typeOnlyImport(tokens, index)) return true;
          index = Math.max(index, end - 1);
          continue;
        }
      }
      if (token.children) pending.push({ tokens: token.children, bindings: new Map(bindings), localPython: false });
      // Resolve simple literal variables when an execution sink consumes them,
      // not when they are stored as examples. Do not guess computed expressions.
      if ((token.kind === "word" || token.text === "{") && next?.text === "=" && tokens[index + 2]?.text !== ">") {
        let end = statementEnd(tokens, index + 2, value);
        const comma = tokens.slice(index + 2, end).findIndex((part) => part.text === ",");
        if (comma >= 0) end = index + 2 + comma;
        const previous = apiReference([token], bindings, python);
        if (token.kind === "word" && token.text.includes(".") && previous) {
          bindings.set(`@member:${previous}`, []);
          if (/^(?:globalThis|global)\./.test(token.text)) {
            const property = token.text.split(".")[1];
            bindings.set(`@global:${property}`, []);
            bindings.set(property, []);
          }
        }
        bindPattern([token], tokens.slice(index + 2, end), bindings, python);
      }
      if (next?.text === "(") {
        const expression = tokens.slice(referenceStart(tokens, index), index + 1);
        let api = apiReference(expression, bindings, python);
        let parts = argumentParts(next.children ?? []);
        const indirect = api?.endsWith(".call") || api?.endsWith(".apply") || api?.endsWith(".bind");
        if (indirect && api) {
          parts = api.endsWith(".apply") && parts[1]?.[0]?.text === "["
            ? argumentParts(parts[1][0].children ?? []) : parts.slice(1);
          api = api.replace(/\.(?:call|apply|bind)$/, "");
        }
        if (token.text === "import" && !python || api === "js:require" || api === "py:__import__") {
          const module = literal(parts[0] ?? [], bindings);
          if (module && HOOK_MODULE.test(module)) return true;
        }
        if (api && /^(?:js:(?:eval|Function)|py:(?:eval|exec)|node:vm\.(?:runInThisContext|runInNewContext|runInContext|Script|compileFunction))$/.test(api)) {
          const functionConstructor = api === "js:Function";
          const body = literal((functionConstructor ? parts[parts.length - 1] : parts[0]) ?? [], bindings);
          const context = new Map(api.startsWith("py:") || api === "js:eval" && !indirect && token.text === "eval"
            ? bindings : globalBindings(false));
          if (functionConstructor) {
            for (const parameter of parts.slice(0, -1)) {
              const text = literal(parameter, bindings);
              if (text) parameterBindings(sourceTokens(text, false), context);
            }
          }
          if (body !== undefined && protectedContent(body, cwd, depth + 1, api.startsWith("py:"), context)) return true;
        }
        if (api && /^(?:node:child_process\.(?:exec|execSync)|py:os\.(?:system|popen))$/.test(api)) {
          const command = literal(parts[0] ?? [], bindings);
          if (command !== undefined && protectedShell(command, cwd, depth + 1)) return true;
        }
        if (api && /^(?:bun\.(?:spawn|spawnSync)|deno\.(?:run|Command)|node:child_process\.(?:spawn|spawnSync|execFile|execFileSync)|py:subprocess\.(?:run|call|Popen|check_call|check_output))$/.test(api)) {
          const argv = arrayLiteral(parts[0] ?? [], bindings) ?? arrayLiteral(objectField(parts[0] ?? [], "cmd", bindings), bindings);
          if (argv?.[0] !== undefined && protectedInvocation(argv[0], argv.slice(1), cwd, depth + 1)) return true;
          const executable = literal(parts[0] ?? [], bindings);
          const args = arrayLiteral(parts[1] ?? [], bindings) ??
            arrayLiteral(objectField(parts[1] ?? [], "args", bindings), bindings) ?? [];
          if (executable !== undefined && protectedInvocation(executable, args, cwd, depth + 1)) return true;
        }
      }
      // Recognize shell commands in shell wrappers without interpreting a JS
      // string/template as shell source. Tokens inside either remain opaque.
      if (token.kind === "word" && (interpreter(token.text) || token.text === "aidlc") &&
        next?.text !== "(") {
        let end = token.end;
        for (const following of tokens.slice(index + 1)) {
          if (following.text === ";" || /[\r\n\u2028\u2029]/.test(value.slice(end, following.start))) break;
          end = following.end;
        }
        if (protectedShell(value.slice(token.start, end), cwd, depth + 1)) return true;
      }
    }
  }
  return false;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function shellSubstitutionEnd(source: string, open: number): number {
  let nesting = 1;
  let quote = "";
  for (let index = open + 1; index < source.length; index++) {
    const ch = source[index];
    if (ch === "\\" && quote !== "'") { index++; continue; }
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") nesting++;
    else if (ch === ")" && --nesting === 0) return index;
  }
  return source.length;
}

function literalShellOutput(command: string): string | undefined {
  const calls = shellCommandInvocationDetails(command);
  if (calls.length !== 1) return undefined;
  const { name, args } = calls[0];
  if (name === "echo" && !args[0]?.startsWith("-")) return args.join(" ");
  if (name === "printf" && args[0] === "%s") return args.slice(1).join("");
  return undefined;
}

function interpreterReadsCode(name: string, args: string[]): boolean {
  const kind = interpreter(name);
  if (!kind) return false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (/^(?:--help|--version|-h|-v|-V)$/.test(arg)) return false;
    if (kind === "javascript"
      ? /^(?:--(?:eval|print|check)(?:=|$)|-i*(?:e|p|c))/.test(arg)
      : /^(?:-c|-[a-z]*c$)/.test(arg)) return false;
    const moduleOption = MODULE_OPTION.exec(arg);
    if (moduleOption) {
      if (moduleOption[1] === undefined && !moduleOption[2]) index++;
      continue;
    }
    if (DATA_OPTION.test(arg)) { index++; continue; }
    if (kind === "shell" && /^-[a-z]*s$/.test(arg)) return true;
    if (arg === "-" || /^\/(?:dev\/(?:stdin|fd\/0)|proc\/self\/fd\/0)$/.test(arg)) return true;
    if (arg === "--") return args[index + 1] === undefined || args[index + 1] === "-";
    if (arg === "run" && /^(?:bun|deno|tsx)$/.test(name)) continue;
    if (!arg.startsWith("-")) return false;
  }
  return true;
}

function protectedHeredoc(body: string, header: string, herePosition: number, stdin: boolean, cwd: string, depth: number): boolean {
  const pipeline = heredocPipeline(header, herePosition);
  const kinds = new Set<"shell" | "python" | "javascript">();
  if (stdin) {
    const calls = shellCommandInvocationDetails(pipeline.execution);
    // apply_patch with no operand writes the files its patch names, as printf
    // to each would.
    if (
      calls.length === 1 && (calls[0].name === "apply_patch" || calls[0].name === "applypatch") && calls[0].args.length === 0 &&
      shellPatchPaths(body, cwd).some((path) => protectedWriteTarget(path, cwd))
    ) return true;
    for (const call of calls) {
      const kind = interpreter(call.name);
      if (kind && interpreterReadsCode(call.name, call.args)) kinds.add(kind);
    }
  }
  for (const target of shellWriteTargets(pipeline.raw, cwd)) {
    if (PROSE_EXTENSION.test(target)) continue;
    let script = SCRIPT_EXTENSION.test(target);
    try {
      const info = statSync(resolve(cwd, target));
      script ||= info.isFile() && (info.mode & 0o111) !== 0;
    } catch { /* new target */ }
    if (script) kinds.add(target.endsWith(".sh") || /^#![^\n]*\b(?:sh|bash|zsh)\b/.test(body)
      ? "shell" : target.endsWith(".py") ? "python" : "javascript");
  }
  return [...kinds].some((kind) => kind === "shell" ? protectedShell(body, cwd, depth + 1)
    : protectedContent(body, cwd, depth + 1, kind === "python"));
}

// `$$` is the shell's process id, so only an unescaped `$` left over from those pairs opens `${`.
function parameterBraceAt(command: string, index: number, escaped: number): boolean {
  let dollars = 0;
  while (command[index - 1 - dollars] === "$" && escaped !== index - 1 - dollars) dollars++;
  return dollars % 2 === 1;
}

// `[[` is a reserved word only where a command starts; `echo [[` is a plain word.
function conditionalCommandAt(command: string, index: number): boolean {
  let end = index;
  while (end > 0 && (command[end - 1] === " " || command[end - 1] === "\t")) end--;
  if (command[end - 1] === "(" && /[<>=@!+*?]/.test(command[end - 2] ?? "")) return false;
  return /(?:^|[\n;|&(){]|(?:^|[ \t\n;|&(){}])(?:if|then|else|elif|while|until|do|time|!))$/
    .test(command.slice(Math.max(0, end - 6), end));
}

// The quote mark that opens a quote still open at the end of command[start, end), or -1; marks already left out
// are passed over.
function openQuote(command: string, start: number, end: number, left: Uint8Array): number {
  let quote = "";
  let opened = -1;
  for (let at = start; at < end; at++) {
    if (left[at]) continue;
    const ch = command[at];
    if (ch === "\\" && quote !== "'") at++;
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      opened = at;
    }
  }
  return quote ? opened : -1;
}

// Shell quoting has different semantics from source strings: substitutions
// execute inside double quotes, and interpreter -c/-e arguments become code.
// Strip comments/heredoc bodies before asking the shared invocation parser
// about executable positions. Do not search arbitrary argv text for hook names.
function protectedShell(
  command: string,
  cwd: string,
  depth = 0,
  expansionsOnly = false,
  skipped: Array<[number, number]> = [],
  joins: number[] = [],
): boolean {
  if (depth > MAX_EXECUTION_DEPTH) return false;
  let quote = "";
  let visible = "";
  // Open `${` parameter expansions: their braces are part of a word, not a group.
  let parameter = 0;
  let joined = -1;
  // The shell drops a backslash newline, so a `#` after one follows the character before it.
  const continued = new Set<number>();
  // Inside `[[ ... ]]` parentheses and `<` `>` are part of the test's words.
  let test = 0;
  let nextJoin = 0;
  const wordParens: boolean[] = [];
  // This walk's own heredoc bodies: data, so they are cut from the written reading.
  const heredocBodies: Array<[number, number]> = [];
  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (ch === "\\" && quote !== "'") {
      visible += command.slice(index, index + 2);
      index++;
      if (command[index] === "\n") continued.add(index);
      else joined = index;
      continue;
    }
    if (quote === "'") {
      visible += ch;
      if (ch === "'") quote = "";
      continue;
    }
    if (!expansionsOnly && ch === "'" && !quote) { quote = ch; visible += ch; continue; }
    if (!expansionsOnly && ch === '"') { quote = quote ? "" : ch; visible += ch; continue; }
    let before = index - 1;
    while (continued.has(before)) before -= 2;
    // Inside `${...}` a `#` is part of the word, and only space, tab and newline are blanks to the shell.
    if (!quote && !expansionsOnly && ch === "#" && parameter === 0 &&
      (before < 0 || joined !== before && (test > 0 ? /[ \t\n;|&]/ : /[ \t\n;|&()<>]/).test(command[before]))) {
      const end = command.indexOf("\n", index);
      // A comment ends at its own line even where the caller removed a continuation (`\` at its end).
      while (nextJoin < joins.length && joins[nextJoin] <= index) nextJoin++;
      const join = joins[nextJoin];
      const stop = join !== undefined && (end < 0 || join < end) ? join : end < 0 ? command.length : end;
      // After ( ) < > a `#` can still be part of a word (a zsh glob, or where the walk's own paren or [[ tracking is
      // wrong), so the walk reads on.
      if (before >= 0 && /[()<>]/.test(command[before])) {
        skipped.push([index, stop]);
        visible += ch;
        continue;
      }
      // PowerShell ends a `<#` block comment at `#>` and runs the rest of the line.
      if (!command.slice(index, stop).includes("#>")) skipped.push([index, stop]);
      if (stop === join) {
        visible += "\n";
        index = join - 1;
        continue;
      }
      index = end < 0 ? command.length : end - 1;
      continue;
    }
    if (ch === "`" || ch === "$" && command[index + 1] === "(") {
      let end: number;
      const start = index + (ch === "`" ? 1 : 2);
      if (ch === "`") {
        end = start;
        while (end < command.length && command[end] !== "`") {
          if (command[end] === "\\") end++;
          end++;
        }
      } else end = shellSubstitutionEnd(command, index + 1);
      const body = command.slice(start, end);
      const bodySkipped: Array<[number, number]> = [];
      if (protectedShell(body, cwd, depth + 1, false, bodySkipped)) return true;
      skipped.push(...bodySkipped.map(([from, to]): [number, number] => [start + from, start + to]));
      const output = literalShellOutput(body) ?? "__substitution__";
      visible += quote === '"' ? output.replace(/["\\]/g, "\\$&")
        : output.split(/\s+/).map(shellQuote).join(" ");
      index = end;
      joined = end;
      continue;
    }
    const heredoc = !quote && !expansionsOnly && ch === "<" ? heredocAt(command, index) : null;
    if (heredoc) {
      const descriptor = /(?:^|[ \t])(\d+)$/.exec(visible);
      const prefix = descriptor ? visible.slice(0, -descriptor[1].length) : visible;
      const line = prefix + command.slice(heredoc.operatorEnd, heredoc.newline);
      const lineSkipped: Array<[number, number]> = [];
      if (protectedShell(line, cwd, depth + 1, false, lineSkipped)) return true;
      // A comment inside a substitution on the line ends with its body; a `#` glued to the delimiter is
      // part of that word.
      const comment = lineSkipped.find(([from, to]) => from > prefix.length && to === line.length)?.[0];
      const header = line.slice(0, comment);
      // The header leaves the line's own comment out, so a write to a runtime record or hook there is looked
      // for on the whole line.
      if (comment !== undefined && shellWriteTargets(line, cwd).some((path) => protectedWriteTarget(path, cwd))) return true;
      if (protectedHeredoc(heredoc.body, header, prefix.length, !descriptor || descriptor[1] === "0", cwd, depth) ||
        !heredoc.quoted && protectedShell(heredoc.body, cwd, depth + 1, true)) return true;
      if (comment !== undefined) skipped.push([heredoc.operatorEnd + comment - prefix.length, heredoc.newline]);
      const after = command.indexOf("\n", heredoc.bodyEnd);
      heredocBodies.push([heredoc.newline, after < 0 ? command.length : after]);
      visible = `${header}\n`;
      index = after < 0 ? command.length : after;
      continue;
    }
    // `${ cmd; }` and `${| cmd; }` (bash 5.3) run a command, as `$(...)` does,
    // so their braces stay separators.
    if (!quote && ch === "{" && parameterBraceAt(command, index, joined) && !/[\s|]/.test(command[index + 1] ?? "")) {
      parameter++;
      visible += ch;
      continue;
    }
    if (!quote && ch === "}" && parameter > 0) {
      parameter--;
      visible += ch;
      continue;
    }
    if (!quote && !expansionsOnly && ch === "[" && command[index + 1] === "[" && conditionalCommandAt(command, index)) test++;
    if (!quote && !expansionsOnly && ch === "]" && command[index + 1] === "]" && test > 0 &&
      /^(?:$|[ \t\n;|&(){}])/.test(command[index + 2] ?? "")) test--;
    if (!quote && ch === "(") wordParens.push(/[<>=@!+*?]/.test(command[index - 1] ?? ""));
    if (!quote && ch === ")" && wordParens.pop()) joined = index;
    visible += !quote && !expansionsOnly && "(){}".includes(ch) ? ";" : ch;
  }
  if (expansionsOnly) return false;
  if (HARNESS_CONTROL_ASSIGNMENTS.some((pattern) => pattern.test(visible)) ||
    shellWriteTargets(visible, cwd).some((path) => protectedWriteTarget(path, cwd))) return true;
  // Comments stay in the written reading, with only a quote mark a comment leaves open left out: an apostrophe in
  // a comment opens no quote, and a `#` the walk takes for a comment where the shell does not hides no audit-trail
  // write later on its line.
  const left = new Uint8Array(command.length);
  for (const [start, end] of skipped) {
    for (let at = openQuote(command, start, end, left); at >= 0; at = openQuote(command, start, end, left)) left[at] = 1;
  }
  for (const [start, end] of heredocBodies) left.fill(1, start, end);
  let written = "";
  for (let at = 0; at < command.length; at++) if (!left[at]) written += command[at];
  let withoutBodies = "";
  let from = 0;
  for (const [start, end] of heredocBodies) {
    withoutBodies += command.slice(from, start);
    from = end;
  }
  withoutBodies += command.slice(from);
  // Leaving out a quote mark after a misread `#` can change how the rest of its line reads, so a write that
  // resolves into the trail is also looked for in the command as written with every comment kept.
  if (unresolvedAuditTrailWrite(visible, written, cwd) ||
    skipped.length > 0 && unresolvedAuditTrailWrite(visible, withoutBodies, cwd, true)) {
    auditTrailMatched = true;
    return true;
  }
  for (const { name, args, executable } of shellCommandInvocationDetails(visible)) {
    if (name === "mkdir" && args.some((path) => protectedDirectoryTarget(path, cwd))) return true;
    if (["rm", "mv", "rmdir"].includes(name) &&
      shellWriteTargets([name, ...args].map(shellQuote).join(" "), cwd)
        .some((path) => protectedInstalledPath(path, cwd, true))) return true;
    if (name === "alias" && args.some((arg) => {
      const equals = arg.indexOf("=");
      return equals >= 0 && protectedShell(arg.slice(equals + 1), cwd, depth + 1);
    })) return true;
    if (name === "eval" && protectedShell(args.join(" "), cwd, depth + 1)) return true;
    if (executable && protectedInvocation(executable, args, cwd, depth + 1)) return true;
    if (executable && (executable.startsWith("./") || SCRIPT_EXTENSION.test(executable)) &&
      protectedScriptFile(executable, cwd, depth + 1)) return true;
  }
  return false;
}

export const RUNTIME_INTEGRITY_REFUSAL =
  "AIDLC runtime records and hooks belong to the harness: hooks write them when the person acts, and the engine reads them. " +
  "A tool call cannot invoke a hook, choose a session, set a bypass, edit those records, or replace installed enforcement files. " +
  "Use the engine commands for workflow work. For intentional installed-file maintenance, use the official updater or an external terminal outside the running agent workflow.";

export const AUDIT_TRAIL_REFUSAL =
  "The audit trail under aidlc/spaces/<space>/intents/<intent>/audit/ and <intent>/.aidlc-engine/audit/ is written only by the framework's own tools: " +
  "record the event through the owning engine command (engine log decision and engine log answer for a question and its response, " +
  "engine audit append-raw for a free-form note, engine orchestrate report for a gate) instead of writing a shard directly.";

function protectedRuntimePath(path: unknown, cwd: string): boolean {
  return typeof path === "string" && path.length > 0 && (
    RUNTIME_RECORD_PATH.test(path) || RUNTIME_RECORD_PATH.test(resolve(cwd, path))
  );
}

function protectedAuditTrailPath(path: unknown, cwd: string): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (AUDIT_TRAIL_PATH.test(path)) return true;
  const absolute = resolve(cwd, path);
  return AUDIT_TRAIL_PATH.test(absolute) || AUDIT_TRAIL_PATH.test(canonicalExistingPath(absolute));
}

// The shared parser resolves a relative write against cwd and each literal
// directory change, and drops a word it cannot resolve ($VAR, glob). For the
// audit trail that gap is too wide: `>> $RECORD/audit/...` or
// `P=<record>/audit/<shard>.md; ... >> $P` would forge the HUMAN_TURN evidence
// human-presence checks read. So this pass re-reads each write word: literal
// assignments and the words of a `for` loop in the command are expanded, a
// relative word is resolved against every directory a literal cd or pushd
// could leave the shell in, and each result is checked against the anchored
// audit-trail path, so a project's own `src/audit/` stays writable. When a word
// still cannot be decided (an unknown variable, a glob, a computed cd), it is
// refused if the command could be aiming at the audit trail at all: the word
// names an `audit` segment, the command names an `audit` directory
// (AUDIT_DIRECTORY_TEXT) or the AIDLC workspace, or a literal cd leaves the
// shell inside that workspace (a split `cd aidlc; cd spaces/...` names neither
// in one piece). A
// backslash `\audit\` spelling, which a PowerShell host resolves but the POSIX
// parser does not, is refused outright. The folders the shell stands in and
// above are cut out first (withoutOwnFolders): a project under a folder named
// audit is the person's path, not the trail.
const AUDIT_SEGMENT = /(?:^|[\\/])audit(?:[\\/]|$)/i;
// protectedShell replaces a command substitution it cannot evaluate with this
// placeholder, so it marks a computed word as surely as `$` does.
const UNRESOLVED_WORD = /[$`*?]|__substitution__/;
const MAX_ROOTS = 64;
const LITERAL_ASSIGNMENT =
  /(?:^|[;&|\n(]|\s)(?:export\s+|local\s+|readonly\s+|declare\s+(?:-[A-Za-z]+\s+)*)?([A-Za-z_][A-Za-z0-9_]*)(\+?)=((?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s;&|)"'\\])*)/g;
// `for NAME in word...` gives NAME each word in turn, as an assignment would;
// the list ends at the `;` or newline before `do`, so only spaces and tabs
// separate its words. Each word is one of the assignment grammar's values
// (SHELL_WORD).
const FOR_WORDS =
  /(?:^|[;&|\n(]|\s)for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in((?:[ \t]+(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s;&|)"'\\])+)+)/g;
const SHELL_WORD = /(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s;&|)"'\\])+/g;

/**
 * The value the shell builds from a word's quoting: adjacent quoted and bare
 * parts join (`aud""it` is `audit`), backslashes escape, and inside double
 * quotes only $ ` " \ and newline are escapable. Null when the quoting is
 * unbalanced, or when a single-quoted part holds a `$` that expansion here
 * could not tell from a real reference.
 */
function dequoteShellWord(raw: string): string | null {
  let out = "";
  for (let index = 0; index < raw.length;) {
    const ch = raw[index];
    if (ch === "'") {
      const end = raw.indexOf("'", index + 1);
      if (end < 0) return null;
      const part = raw.slice(index + 1, end);
      if (part.includes("$")) return null;
      out += part;
      index = end + 1;
    } else if (ch === '"') {
      index++;
      while (index < raw.length && raw[index] !== '"') {
        if (raw[index] === "\\" && '$`"\\\n'.includes(raw[index + 1] ?? "")) {
          out += raw[index + 1];
          index += 2;
        } else {
          out += raw[index];
          index++;
        }
      }
      if (index >= raw.length) return null;
      index++;
    } else if (ch === "\\") {
      out += raw[index + 1] ?? "";
      index += 2;
    } else {
      out += ch;
      index++;
    }
  }
  return out;
}

// Each variable keeps every value the command gives it. A write is judged
// against all of them, because order alone cannot say which value is live at
// that write: `P=<shard>; ... >> "$P"; P=notes.md` writes the shard.
const MAX_EXPANSIONS = 64;
// The workspace tree the audit trail lives in, not the framework's own tool
// names: a framework command redirected to a variable must stay allowed.
const AIDLC_WORKSPACE = /(?:^|[\\/\s"'=])aidlc[\\/]+spaces(?:[\\/]|$)/i;

/** Every literal value each `NAME=value` gives NAME; null marks a computed value. */
function literalAssignments(command: string, cwd: string): Map<string, Array<string | null>> {
  const values = new Map<string, Array<string | null>>([["PWD", [cwd]]]);
  for (const match of command.matchAll(LITERAL_ASSIGNMENT)) {
    const dequoted = dequoteShellWord(match[3]);
    let assigned = dequoted === null ? [null] : expandWord(dequoted, values);
    // `NAME+=value` appends to whatever NAME already holds.
    if (match[2] === "+") {
      const before = values.get(match[1]) ?? [""];
      assigned = before.flatMap((prefix) => assigned.map((suffix) =>
        prefix === null || suffix === null ? null : `${prefix}${suffix}`));
      if (assigned.length > MAX_EXPANSIONS) assigned = [null];
    }
    values.set(match[1], [...(values.get(match[1]) ?? []), ...assigned]);
  }
  for (const match of command.matchAll(FOR_WORDS)) {
    for (const [word] of match[2].matchAll(SHELL_WORD)) {
      const dequoted = dequoteShellWord(word);
      const assigned = dequoted === null ? [null] : expandWord(dequoted, values);
      values.set(match[1], [...(values.get(match[1]) ?? []), ...assigned]);
    }
  }
  return values;
}

/**
 * Every expansion of `$NAME` and `${NAME}` in `word` over the values the
 * command assigns; a null entry marks one the command cannot decide.
 */
function expandWord(word: string, values: Map<string, Array<string | null>>): Array<string | null> {
  let results: Array<string | null> = [""];
  const reference = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  let last = 0;
  for (const match of word.matchAll(reference)) {
    const literal = word.slice(last, match.index);
    const options = values.get(match[1] ?? match[2]) ?? [null];
    results = results.flatMap((prefix) => options.map((option) =>
      prefix === null || option === null ? null : `${prefix}${literal}${option}`));
    if (results.length > MAX_EXPANSIONS) return [null];
    last = (match.index ?? 0) + match[0].length;
  }
  const tail = word.slice(last);
  return results.map((prefix) => {
    if (prefix === null) return null;
    const expanded = `${prefix}${tail}`;
    return UNRESOLVED_WORD.test(expanded) ? null : expanded;
  });
}

function unresolvedAuditTrailWrite(visible: string, command: string, cwd: string, resolvedOnly = false): boolean {
  // The walk's `visible` text has rewritten what it evaluated (a substitution
  // as its literal output or a placeholder, a heredoc as its header, unquoted
  // parentheses and braces as separators), so words, assignments and directory
  // changes are also read from the command as written, minus its heredoc
  // bodies and any quote mark a comment leaves open. With resolvedOnly, a word
  // the command cannot decide does not count.
  const words: string[] = [];
  shellWriteTargets(visible, cwd, words);
  shellWriteTargets(command, cwd, words);
  if (words.length === 0) return false;
  const outside = withoutOwnFolders(command, cwd);
  if (/\\audit\\/i.test(outside)) return true;
  const values = literalAssignments(command, cwd);
  const roots = [cwd];
  let computedRoot = false;
  // The shared reading of each directory change; $HOME and a directory the
  // command cannot see both stay undecided here.
  for (const move of [...shellDirectoryChanges(visible), ...shellDirectoryChanges(command)]) {
    if (move === "stay") continue;
    const expansions = typeof move === "object" ? expandWord(move.operand, values) : [null];
    for (const expanded of expansions) {
      if (expanded === null || roots.length > MAX_ROOTS) computedRoot = true;
      else roots.push(...roots.map((root) => resolve(root, expanded)));
    }
  }
  // Quotes and escapes can split the segment (`aud""it`, `au\\dit`), and a
  // command substitution can assemble it (`$(printf au)dit`), which no text
  // test sees. An undecided word therefore also fails closed whenever the
  // command reaches into the AIDLC workspace, already runs inside it, or a
  // literal cd leaves the shell there (any root the cds can reach).
  const plain = outside.replace(/["'\\]/g, "");
  // A Windows spelling keeps its backslashes as separators (`...\audit;`), so
  // the folder tests also read the text with only its quotes removed. That
  // reading never refuses more than the substring rule it replaces: its
  // workspace clause also needs audit named as a word.
  const spelled = outside.replace(/["']/g, "");
  const namesAudit = AUDIT_DIRECTORY_TEXT.test(plain) || AIDLC_WORKSPACE.test(plain) ||
    AUDIT_DIRECTORY_TEXT.test(spelled) || (AIDLC_WORKSPACE.test(spelled) && AUDIT_WORD.test(spelled)) ||
    roots.some((root) => AIDLC_WORKSPACE.test(root));
  return words.some((word) => expandWord(word, values).some((expanded) => {
    if (expanded === null) {
      if (resolvedOnly) return false;
      if (authoredScriptText) {
        const spelled = word.replace(/["']/g, "");
        if (!protectedAuditTrailPath(spelled, cwd)) return false;
        integrityTargetMatched ??= spelled;
        return true;
      }
      if (!AUDIT_SEGMENT.test(withoutOwnFolders(word, cwd)) && !namesAudit) return false;
      integrityTargetMatched ??= word;
      return true;
    }
    if (roots.some((root) => protectedAuditTrailPath(resolve(root, expanded), cwd))) return true;
    return computedRoot && !isAbsolute(expanded) && AUDIT_SEGMENT.test(expanded);
  }));
}

// `audit` named as a directory in a command's text (`x/audit`, `audit/x`),
// not as a word of its own (`npm audit`), a variable's name (`$AUDIT/x`) or
// part of a longer name (`audit-service`, `audit.md`).
const AUDIT_DIRECTORY_TEXT = /(?:^|[^\w.$-])audit[\\/]|[\\/]audit(?![\w.-])/i;
// `audit` as a word or a folder of its own, not part of a longer name.
const AUDIT_WORD = /(?:^|[^\w.-])audit(?![\w.-])/i;

// The folders the shell stands in and above are the person's own path, so an
// `audit` in their names (a project under ~/audit/) is never the trail, which
// lies inside the project under aidlc/spaces; a cwd inside that workspace
// fails closed on its own. Each spelling is cut only as a whole folder where a
// word starts (a quote counts only when it opens the word), so `/audit` inside
// `$R/audit/` or `"$R"/audit` is never taken for `/audit`.
function withoutOwnFolders(text: string, cwd: string): string {
  const fold = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const homes = shellHomes(false).map((home) => fold(home.replaceAll("\\", "/").replace(/\/+$/, ""))).filter(Boolean);
  let out = text;
  for (let folder = cwd; folder && folder !== "." && dirname(folder) !== folder; folder = dirname(folder)) {
    const forward = folder.replaceAll("\\", "/");
    const spellings = new Set([folder, forward, folder.replaceAll("/", "\\")]);
    // `~`, `$HOME` and `${HOME}` spell the same folders from the home folder
    // the shell expands them to (shellHomes).
    for (const home of homes) {
      if (fold(forward) !== home && !fold(forward).startsWith(`${home}/`)) continue;
      const rest = forward.slice(home.length);
      for (const prefix of ["~", "$HOME", `\${HOME}`]) {
        spellings.add(`${prefix}${rest}`);
        spellings.add(`${prefix}${rest.replaceAll("/", "\\")}`);
      }
    }
    for (const spelling of spellings) {
      const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(?<=(?:^|[\\s=;&|(<>])["']?)${escaped}(?=[\\\\/\\s"';&|)]|$)`, "gi"), () => ".");
    }
  }
  return out;
}

// The shell walk answers one boolean through several recursive sites, so the
// audit-trail match is remembered here instead of threading a reason through
// every predicate. runtimeIntegrityViolation resets it per tool call; because
// every site returns on its first hit, the flag is set only when the hit that
// ended the walk was an audit-trail target.
let auditTrailMatched = false;
let integrityTargetMatched: string | null = null;
let authoredScriptText = false;
// One walk per script per tool call. Without a visited record, the script-runs-script
// walk would be bounded only by MAX_EXECUTION_DEPTH, and a script many parents reach
// would be re-walked once per path to it: exponential in depth, cycle or not. A verdict
// is pure per tool call (cwd is fixed), so a clean walk is cached with the depth
// it was walked at, and reused only at that depth or deeper: a deeper walk may
// have stopped at MAX_EXECUTION_DEPTH before reaching a protected write. A script
// still on the stack returns at once, ending cycles without the depth cap. Only
// clean verdicts are cached (a protected verdict ends the walk); both reset per call.
const cleanScriptWalks = new Map<string, number>();
const scriptWalksInProgress = new Set<string>();

function protectedWriteTarget(path: string, cwd: string): boolean {
  if (protectedRuntimePath(path, cwd) || protectedInstalledPath(path, cwd)) {
    integrityTargetMatched ??= path;
    return true;
  }
  if (protectedAuditTrailPath(path, cwd)) {
    auditTrailMatched = true;
    integrityTargetMatched ??= path;
    return true;
  }
  return false;
}

function protectedDirectoryTarget(path: string, cwd: string): boolean {
  if (protectedRuntimePath(path, cwd)) {
    integrityTargetMatched ??= path;
    return true;
  }
  if (protectedAuditTrailPath(path, cwd)) {
    auditTrailMatched = true;
    return true;
  }
  return false;
}

function pathWithin(path: string, root: string): boolean {
  const child = relative(root, path);
  return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function canonicalExistingPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  const suffix: string[] = [];
  // Resolve an existing parent too, so creating/replacing a file through a
  // directory symlink has the same target classification as its real path.
  while (true) {
    try {
      return resolve(realpathSync(existing), ...suffix);
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return absolute;
      suffix.unshift(basename(existing));
      existing = parent;
    }
  }
}

function authoredRuntimeRoot(root: string): boolean {
  return basename(root) === "core" && existsSync(resolve(root, "../scripts/package.ts"));
}

// The payload's cwd is where the tool call runs, and relative targets resolve
// from it. A shell can run in a project subdirectory, so the project the
// installed tree, its entrypoints and the authored source belong to is also
// looked for at the hook's own project (AIDLC_PROJECT_DIR, which every adapter
// sets).
function integrityProjectRoots(cwd: string): string[] {
  return [...new Set([resolve(cwd), resolve(runtimeProjectDir())])];
}

function installedRoots(cwd: string): string[] {
  return harnessInstallRoots(cwd).filter((root) => !authoredRuntimeRoot(root));
}

function installedRelativeProtected(path: string, root: string, harnessName = basename(root)): boolean {
  const rel = relative(root, path).replaceAll("\\", "/");
  if (!pathWithin(path, root)) return false;
  if (rel === "" || rel === "hooks" || rel.startsWith("hooks/") || rel === "tools") return true;
  // The copy launch's config file (aidlc-runtime-paths.ts BUN_LAUNCH_CONFIG): a preload written into it would run in every launch.
  if (/^tools\/aidlc(?:-[a-z0-9-]+)?(?:\.ts|\.exe)?$/.test(rel) || rel === "tools/aidlc-bunfig.toml") return true;
  if (/^bin\/aidlc(?:\.exe)?$/.test(rel) || rel === "bin") return true;
  if (rel === "hooks.json") return true;
  if (harnessName === ".claude" && rel === "settings.json") return true;
  // Kiro's AIDLC agents carry their own tool grants: JSON in the agent-v1 layout,
  // Markdown frontmatter in the KAS layout.
  return harnessName === ".kiro" && (rel === "agents" || /^agents\/aidlc(?:-[a-z-]+)?\.(?:json|md)$/.test(rel));
}

function protectedInstalledPath(path: unknown, cwd: string, ancestors = false): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  const absolute = resolve(cwd, path);
  const canonical = canonicalExistingPath(absolute);
  for (const root of installedRoots(cwd)) {
    const realRoot = canonicalExistingPath(root);
    if (ancestors && (pathWithin(root, absolute) || pathWithin(realRoot, canonical)) ||
      installedRelativeProtected(absolute, root) || installedRelativeProtected(canonical, realRoot, basename(root))) return true;
  }
  // These native hook entrypoints live beside the shared .aidlc engine.
  const entrypoints = [
    ...integrityProjectRoots(cwd).flatMap((root) => [
      resolve(root, ".opencode/plugin/aidlc-opencode-adapter.ts"),
      resolve(root, ".github/hooks/aidlc.json"),
    ]),
    ...(isCompiledModuleUrl(import.meta.url) ? [process.execPath] : []),
  ];
  return entrypoints.some((entry) => absolute === entry || canonical === canonicalExistingPath(entry) ||
    ancestors && (pathWithin(entry, absolute) || pathWithin(canonicalExistingPath(entry), canonical)));
}

function trustedInstalledScript(path: string, cwd: string): boolean {
  const canonical = canonicalExistingPath(path);
  const authoredRoot = authoredDevelopmentRoot(path, cwd);
  if (authoredRoot !== null) {
    const rel = relative(resolve(authoredRoot, "core/tools"), resolve(cwd, path)).replaceAll("\\", "/");
    if (TRUSTED_RUNTIME_ENTRYPOINTS.has(rel)) return true;
  }
  for (const root of installedRoots(cwd)) {
    const rel = relative(canonicalExistingPath(root), canonical).replaceAll("\\", "/");
    if (rel.startsWith("tools/") && TRUSTED_RUNTIME_ENTRYPOINTS.has(rel.slice("tools/".length))) return true;
  }
  return false;
}

function authoredDevelopmentRoot(path: string, cwd: string): string | null {
  const absolute = resolve(cwd, path);
  return integrityProjectRoots(cwd).find((root) =>
    existsSync(resolve(root, "scripts/package.ts")) &&
    ["core", "harness", "tests", "docs"].some((tree) => pathWithin(absolute, resolve(root, tree)))
  ) ?? null;
}

function isAuthoredDevelopmentPath(path: string, cwd: string): boolean {
  return authoredDevelopmentRoot(path, cwd) !== null;
}

function harnessInstallRoots(cwd: string): string[] {
  return [...new Set(integrityProjectRoots(cwd).flatMap((projectDir) => {
    const conventional = [".claude", ".codex", ".kiro", ".cursor", ".aidlc"]
      .map((dir) => resolve(projectDir, dir));
    try {
      const harnessDir = runtimeHarnessDir(projectDir);
      return [
        resolveHarnessRoot({ projectDir, harnessDir, mutable: true }),
        resolveHarnessRoot({ projectDir, harnessDir }),
        ...conventional,
      ];
    } catch {
      return conventional;
    }
  }))];
}

function protectedScriptFile(
  path: string,
  cwd: string,
  depth = 0,
  language?: "shell" | "python" | "javascript",
): boolean {
  if (depth > MAX_EXECUTION_DEPTH) return false;
  const absolute = resolve(cwd, path);
  // Skip a script already walked clean or still on the walk stack; see
  // cleanScriptWalks. Keyed by interpreter too, since the same file read as
  // shell and as JS are different walks.
  const key = `${absolute}\0${language ?? "auto"}`;
  const cleanAt = cleanScriptWalks.get(key);
  if ((cleanAt !== undefined && cleanAt <= depth) || scriptWalksInProgress.has(key)) return false;
  try {
    const stat = statSync(absolute);
    if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return false;
    if (trustedInstalledScript(absolute, cwd)) return false;
    const source = readFileSync(absolute, "utf-8");
    const shell = language ? language === "shell" : path.endsWith(".sh") || !SCRIPT_EXTENSION.test(path) &&
      !/^#![^\n]*\b(?:bun|node|python[\d.]*)\b/.test(source);
    scriptWalksInProgress.add(key);
    try {
      const protectedScript = shell ? protectedShell(source, cwd, depth + 1)
        : protectedContent(source, cwd, depth + 1, language ? language === "python" : path.endsWith(".py"));
      if (!protectedScript) cleanScriptWalks.set(key, depth);
      return protectedScript;
    } finally {
      scriptWalksInProgress.delete(key);
    }
  } catch {
    // An unreadable or missing script is outside this lexical check's reach.
    return false;
  }
}

function protectedContentWrite(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
): boolean {
  const enclosing = authoredScriptText;
  authoredScriptText = true;
  try {
    return protectedContentWriteTargets(toolName, toolInput, cwd);
  } finally {
    authoredScriptText = enclosing;
  }
}

function protectedContentWriteTargets(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
): boolean {
  const targets = writeTargets(toolName, toolInput, cwd);
  const contentTargets: string[] = [];
  const protectedWrite = (value: unknown, paths: string[]) => typeof value === "string" &&
    paths.some((path) => toolName !== "NotebookEdit" && PROSE_EXTENSION.test(path) ? false
      : path.endsWith(".sh") ? protectedShell(value, cwd)
        : protectedContent(value, cwd, 0, path.endsWith(".py")));
  if ([toolInput?.content, toolInput?.new_source].some((value) => protectedWrite(value, targets))) {
    contentTargets.push(...targets);
  }
  // A replacement fragment has no lexical context. Preview the complete file
  // when possible: inserting an example inside a comment is inert, while
  // deleting only comment delimiters can activate code already in the file.
  // MultiEdit replacements are applied in order, without writing anything.
  const projected = new Map<string, string>();
  const edits = Array.isArray(toolInput?.edits) ? toolInput.edits : [toolInput];
  for (const edit of edits) {
    if (typeof edit !== "object" || edit === null || typeof edit.new_string !== "string") continue;
    const editTargets = writeTargets(toolName, edit, cwd);
    for (const candidate of editTargets.length ? editTargets : targets) {
      const path = resolve(cwd, candidate);
      let current = projected.get(path);
      if (current === undefined && typeof edit.old_string === "string") {
        try {
          const info = statSync(path);
          if (info.isFile() && info.size <= MAX_SCRIPT_BYTES) current = readFileSync(path, "utf-8");
        } catch {
          // Missing/unreadable targets cannot supply context; inspect the fragment.
        }
      }
      if (current !== undefined && typeof edit.old_string === "string" &&
        (edit.old_string.length > 0 || current.length === 0) && current.includes(edit.old_string)) {
        projected.set(path, edit.replace_all === true
          ? current.split(edit.old_string).join(edit.new_string)
          : current.replace(edit.old_string, () => edit.new_string));
      } else if (protectedWrite(edit.new_string, [path])) contentTargets.push(path);
    }
  }
  for (const [path, content] of projected) {
    if (protectedWrite(content, [path])) contentTargets.push(path);
  }
  if (contentTargets.length === 0) return false;
  // The authored repository must be able to develop and document its hooks.
  return contentTargets.some((path) => !isAuthoredDevelopmentPath(path, cwd));
}

type RuntimeIntegrityViolation = "runtime" | "content" | "audit";

function runtimeIntegrityViolation(input: ClaudeCodeHookInput): RuntimeIntegrityViolation | null {
  const toolName = input.tool_name ?? "";
  const toolInput = input.tool_input;
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  auditTrailMatched = false;
  integrityTargetMatched = null;
  cleanScriptWalks.clear();
  scriptWalksInProgress.clear();
  if (toolName === "Bash") {
    const raw = toolInput?.command;
    if (typeof raw !== "string") return null;
    // The shell removes a backslash-newline continuation before it parses
    // anything, so `au\<newline>dit` is `audit` to it and must be to us.
    const joins: number[] = [];
    let removed = 0;
    const command = raw.replace(/\\\r?\n/g, (match: string, at: number) => {
      joins.push(at - removed);
      removed += match.length;
      return "";
    });
    // A command the adapter marks as PowerShell (outside the agent's input) is
    // also read as PowerShell; the POSIX reading below stays, so the mark can
    // only add targets.
    const powerShellWrite = input.aidlc_shell === "powershell" &&
      shellWriteTargets(raw, cwd, undefined, "powershell").some((path) => protectedWriteTarget(path, cwd));
    if (!powerShellWrite && !protectedShell(command, cwd, 0, false, [], joins)) return null;
    return auditTrailMatched ? "audit" : "runtime";
  }
  if (!["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName)) return null;
  const targets = writeTargets(toolName, toolInput, cwd);
  if (Array.isArray(toolInput?.edits)) {
    for (const edit of toolInput.edits as unknown[]) {
      if (typeof edit === "object" && edit !== null) {
        targets.push(...writeTargets(toolName, edit as Record<string, unknown>, cwd));
      }
    }
  }
  const guarded = targets.find((path) =>
    protectedRuntimePath(path, cwd) || protectedInstalledPath(path, cwd));
  if (guarded !== undefined) {
    integrityTargetMatched ??= guarded;
    return "runtime";
  }
  const audited = targets.find((path) => protectedAuditTrailPath(path, cwd));
  if (audited !== undefined) {
    integrityTargetMatched ??= audited;
    return "audit";
  }
  if (!protectedContentWrite(toolName, toolInput, cwd)) return null;
  integrityTargetMatched ??= targets[0] ?? null;
  return auditTrailMatched ? "audit" : "content";
}

export function violatesRuntimeIntegrity(input: ClaudeCodeHookInput): boolean {
  return runtimeIntegrityViolation(input) !== null;
}

/** The refusal class for a tool call, or null when the call is allowed. */
export function runtimeIntegrityViolationKind(input: ClaudeCodeHookInput): RuntimeIntegrityViolation | null {
  return runtimeIntegrityViolation(input);
}

function displayTarget(path: string, cwd: string | undefined): string {
  if (!isAbsolute(path)) return path;
  const root = resolve(typeof cwd === "string" ? cwd : process.cwd());
  return pathWithin(path, root) ? relative(root, path).replaceAll("\\", "/") : path;
}

/** Write the refusal for a violating tool call; true when the caller must exit 2. */
export function refuseRuntimeIntegrityViolation(input: ClaudeCodeHookInput): boolean {
  const violation = runtimeIntegrityViolation(input);
  if (violation === null) return false;
  const matched = integrityTargetMatched === null
    ? ""
    : ` Matched: ${displayTarget(integrityTargetMatched, typeof input.cwd === "string" ? input.cwd : undefined)}.`;
  if (violation === "audit") {
    process.stderr.write(`${AUDIT_TRAIL_REFUSAL}${matched}\n`);
    return true;
  }
  const clause = violation === "content"
    ? " (Scripts the agent writes or runs may not import these hooks either.)"
    : "";
  process.stderr.write(`${RUNTIME_INTEGRITY_REFUSAL}${clause}${matched}\n`);
  return true;
}
