import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import {
  colorEnabled,
  configureColor,
  errorLabel,
  fixLabel,
  heading,
} from "./aidlc-color.ts";
import { aidlcInvocation, bunLaunchFor } from "./aidlc-runtime-paths.ts";

export const ROUTE_NAMESPACE_DECLARATIONS = {
  public: { trustedPrefix: false },
  engine: { trustedPrefix: true },
  system: { trustedPrefix: false },
} as const;

export type RouteNamespaceName = keyof typeof ROUTE_NAMESPACE_DECLARATIONS;

const trustedNamespaces = Object.entries(ROUTE_NAMESPACE_DECLARATIONS)
  .filter(([, declaration]) => declaration.trustedPrefix)
  .map(([namespace]) => namespace as RouteNamespaceName);

if (trustedNamespaces.length !== 1) {
  throw new Error(
    `route namespace declarations must identify exactly one trusted prefix; found ${trustedNamespaces.length}`,
  );
}

export const TRUSTED_ROUTE_NAMESPACE = trustedNamespaces[0];
export const TRUSTED_COMMAND_PREFIX = `aidlc ${TRUSTED_ROUTE_NAMESPACE}`;
export const TRUSTED_COMMAND_TOKENS = ["aidlc", TRUSTED_ROUTE_NAMESPACE] as const;
export const UNTRUSTED_ROUTE_NAMESPACES = Object.keys(ROUTE_NAMESPACE_DECLARATIONS)
  .filter((namespace) =>
    namespace !== "public" && namespace !== TRUSTED_ROUTE_NAMESPACE
  ) as RouteNamespaceName[];

export function trustedCommand(suffix = ""): string {
  return suffix ? `${TRUSTED_COMMAND_PREFIX} ${suffix}` : TRUSTED_COMMAND_PREFIX;
}

// The hash Codex records in [hooks.state] when a person trusts one hook. The
// identity is {event_name: <snake>, matcher: <the group's, when it has one>,
// hooks: [{async: false, command, timeout: <seconds>, type: "command"}]} as
// sorted compact JSON, then sha256 (checked against the hashes Codex 0.160.0
// wrote after "Trust all"). The shipped trust seed and the doctor both hash
// through here, so they count what Codex trusts.
export function codexHookTrustHash(
  eventName: string,
  command: string,
  timeout: number,
  matcher?: string,
): string {
  const identity = {
    event_name: eventName,
    ...(matcher === undefined ? {} : { matcher }),
    hooks: [{ async: false, command, timeout, type: "command" }],
  };
  const sortKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, sortKeys(record[key])]));
    }
    return value;
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(sortKeys(identity)), "utf-8").digest("hex")}`;
}

// The Cursor CLI permission for the trusted prefix. Cursor reads only the
// first token as a Shell entry's command base, and the rest after a colon as
// an argument glob, so `Shell(aidlc engine *)` would name no command at all.
export function cursorTrustedShell(): string {
  const [command, ...rest] = TRUSTED_COMMAND_TOKENS;
  return `Shell(${command}:${[...rest, "*"].join(" ")})`;
}

// Lightweight dispatcher grammar. aidlc-lib.ts retains the same public
// workspace helpers for methodology callers; keeping this copy in the existing
// command module avoids loading the full methodology graph at CLI startup.
// --- Hook groups: one process for the checks before a tool call -------------
//
// A host that registers several hooks for one event starts each as its own
// process, and each one loads the whole engine before its self-filter decides
// there is nothing to do. On Claude Code a shell call started four guard
// processes that way, and on a small machine with several helpers in flight
// those loads reached gigabytes and ended runs mid-stage (#2066). So the
// settings.json rows for the four checks are ONE row calling
// `engine hook guard-tool-call`, and the dispatcher runs these members in its
// own process. Each member keeps the matcher its own row had, as a regular
// expression over the tool name, so a tool reaches exactly the checks it
// reached before: reads and searches go to the three that read, while only a
// write, a shell command or a dispatch reaches the plan-approval guard. The
// group is a registration, not a check: it decides nothing itself. On Claude
// Code the row also carries the question box (AskUserQuestion), which no member
// matches, so the code plan question's box can show the plan's lines
// (runGroupMembers in aidlc.ts).
//
// The doctor reads this table too (aidlc-utility.ts), to check that every
// member's hook file ships and to treat drift on the row as flow-altering, so
// the row and the files it stands for cannot drift apart.
export const PRE_TOOL_USE_GROUP_TARGET = "guard-tool-call";

export interface HookGroupMember {
  /** The hook's name, as `engine hook <name>` and `aidlc-<name>.ts`. */
  readonly hook: string;
  /** The tools this member runs for. */
  readonly matcher: string;
  /** The matcher of the member's own row as 2.8.0 to 2.11.0 shipped it. */
  readonly releasedRow: string;
}

const READ_WRITE_OR_BASH = "Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|LS|Glob|Grep|Bash";
const WRITE_BASH_OR_DISPATCH = "Edit|MultiEdit|Write|NotebookEdit|Bash|Task|Agent";
// Claude Code on Windows also runs shell commands through its PowerShell tool,
// which the group hands its members as a Bash call read as PowerShell
// (runGroupMembers in aidlc.ts).
const READ_WRITE_OR_SHELL = `^(?:${READ_WRITE_OR_BASH}|PowerShell)$`;
const WRITE_SHELL_OR_DISPATCH = `^(?:${WRITE_BASH_OR_DISPATCH}|PowerShell)$`;

const HOOK_GROUPS: Readonly<Record<string, ReadonlyArray<HookGroupMember>>> = {
  [PRE_TOOL_USE_GROUP_TARGET]: [
    { hook: "state-transition-guard", matcher: READ_WRITE_OR_SHELL, releasedRow: READ_WRITE_OR_BASH },
    { hook: "reviewer-scope", matcher: READ_WRITE_OR_SHELL, releasedRow: READ_WRITE_OR_BASH },
    { hook: "review-freeze", matcher: READ_WRITE_OR_SHELL, releasedRow: READ_WRITE_OR_BASH },
    { hook: "plan-approval-guard", matcher: WRITE_SHELL_OR_DISPATCH, releasedRow: WRITE_BASH_OR_DISPATCH },
  ],
};

/** The hooks this registration runs, in order, or null when it is not a group. */
export function hookGroupMembers(
  target: string,
): ReadonlyArray<HookGroupMember> | null {
  return Object.hasOwn(HOOK_GROUPS, target) ? HOOK_GROUPS[target] : null;
}

/** The hook names every group stands for, for a reader that checks files. */
export function hookGroupMemberNames(target: string): string[] {
  return (hookGroupMembers(target) ?? []).map((member) => member.hook);
}

/**
 * Whether a settings.json row is the one 2.8.0 to 2.11.0 shipped for a check
 * this group runs since: that check, on that event, for the tools it named. The
 * same check on another event or for other tools is a row the person wrote.
 */
export function replacedByHookGroup(
  target: string,
  hook: string,
  event: string,
  matcher: unknown,
): boolean {
  return event === "PreToolUse" && (hookGroupMembers(target) ?? []).some((member) =>
    member.hook === hook && member.releasedRow === matcher
  );
}

export const PINNED_TOP_LEVEL_ROUTES = [
  "next",
  "continue",
  "report",
  "park",
  "team-board",
  "unit",
  "compose",
  "--claim",
  "--release",
  "--status",
  "--resume",
  "--scope",
] as const;

export const PINNED_SYSTEM_GROUPS = ["workspace-sync"] as const;

// The engine nouns that run on the active install, as doctor does, never on a project's pin.
const ACTIVE_ENGINE_GROUPS: readonly string[] = ["issue-report"];

/**
 * The words AI-DLC's own commands answer to as the first word of `aidlc <word>`
 * or `/aidlc <word>`: the dispatcher's public verbs and nouns, its namespaces,
 * and the chat's own leading words (aidlc-lib.ts WORKSPACE_VERBS,
 * ORCHESTRATOR_VERBS, the knowledge, plugin and unit nouns). A plugin command
 * with one of these names is skipped, so core's command always keeps it. A
 * literal list, as aidlc-lib.ts imports this module; t-plugin-named-commands
 * pins it against ROUTES and those sets.
 */
export const CORE_COMMAND_WORDS: ReadonlySet<string> = new Set([
  "next", "continue", "report", "park", "unpark", "team-board", "compose",
  "doctor", "version", "help", "config", "update", "use", "uninstall", "status",
  "unit", "attest", "plugin", "knowledge", "engine", "system",
  "space", "space-create", "intent",
]);

/** A plugin command's name, and its script: one .ts file directly in tools/. */
export const PLUGIN_COMMAND_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const PLUGIN_COMMAND_SCRIPT_RE = /^tools\/[A-Za-z0-9][A-Za-z0-9._-]*\.ts$/;

// The sections `aidlc config <section>` takes (aidlc-init.ts reads them).
export const CONFIG_SECTIONS = ["models", "runtime", "providers", "trust", "flags", "project"] as const;

/**
 * The flags `next` takes with no value. NEXT_FLAGS in aidlc-lib.ts takes them
 * from here, and the dispatcher, which does not load that module, reads the
 * same list where it finds the person's words on a `next` line.
 */
export const NEXT_VALUELESS_FLAGS: ReadonlySet<string> = new Set([
  "--resume",
  "--single",
  "--new-intent",
  "--new-scope",
  "--continue",
  "--change",
  "--every-unit",
  "--unit-plan",
  "--units",
  // Retired, still taken so the token never becomes task text.
  "--init",
  "--force",
]);

/**
 * Whether the token after a flag on a `next` line is that flag's value rather
 * than a word of the person's: the next token that is not flag-shaped, unless
 * `next` takes the flag with no value.
 */
export function nextFlagTakesFollowing(flag: string, following: string | undefined): boolean {
  return following !== undefined && !following.startsWith("-") && !NEXT_VALUELESS_FLAGS.has(flag);
}

export type UnitGrammar = {
  /** The verb takes the Unit's name, its one word that is not an option. */
  name: boolean;
  /** The one word it takes that is not a Unit's name, as its usage shows it (`lead-sign-off on|off`). */
  word?: string;
  /** The options the verb reads that take a value, as aidlc-lib.ts parseArgs keys them. */
  options: readonly string[];
  /** The options it reads that take none, so the word after one is never its value. */
  switches?: readonly string[];
  /** Its usage after the invocation, the line `--help` prints. */
  usage: string;
};

/**
 * The `unit` noun's verbs as the Unit tool runs them (aidlc-unit.ts main): whether
 * each takes the Unit's name, the options it reads and its usage. The Unit tool
 * checks a command's words against it before the verb runs, the dispatcher's
 * `unit` route takes its usage forms from it, and UNIT_VERBS is read from it.
 */
export const UNIT_GRAMMAR: Readonly<Record<string, UnitGrammar>> = {
  adopt: { name: true, options: [], usage: "unit adopt <unit>" },
  amend: {
    name: true,
    options: ["input", "answer", "proposal", "file", "message", "request-file", "person-words"],
    usage: "unit amend <unit> --input <file> --answer <approve|reject> [--proposal <revision>] [--file <text the lead approves>] " +
      "[--message <id>] (--request-file <file> | --person-words <text>), or unit amend --input <file> " +
      "[--file <file with the lead's new text>] [--message <id>] (--request-file <file> | --person-words <text>) " +
      "for the lead's own change",
  },
  assign: {
    name: false,
    options: ["here", "request-file", "person-words"],
    usage: "unit assign --here <unit>[,<unit>...] [--request-file <file> | --person-words <text>]",
  },
  "catch-up": { name: false, options: [], usage: "unit catch-up" },
  claim: {
    name: true,
    options: ["team", "request-file", "rhythm", "message"],
    usage: "unit claim <unit> [--team <label> | --request-file <file>] [--rhythm per-stage|unit-end] [--message <id>]",
  },
  "commit-record": {
    name: false,
    options: ["commit-message-file", "leave"],
    switches: ["update"],
    usage: "unit commit-record [--update [--leave <path>]...] [--commit-message-file <file>]",
  },
  gate: {
    name: true,
    options: ["decision", "user-input", "request-file"],
    usage: "unit gate <unit> --decision <approve|reject> (--user-input <text> | --request-file <file>)",
  },
  land: {
    name: true,
    options: ["step", "target", "strategy", "user-input"],
    switches: ["accept-released-attempt"],
    usage: "unit land <unit> [--step git|state|audit|all] [--target <branch>] [--strategy merge] " +
      "[--accept-released-attempt --user-input <acknowledgment>]",
  },
  "lead-here": {
    name: false,
    options: ["message", "request-file", "person-words"],
    switches: ["off"],
    usage: "unit lead-here [--off] [--message <id>] (--request-file <file> | --person-words <text>)",
  },
  "lead-sign-off": {
    name: false,
    word: "on|off",
    // The two word options are taken and left unread, so a script or an older step's line still runs: the row's
    // words come only from the message --message names.
    options: ["message", "request-file", "person-words"],
    usage: "unit lead-sign-off on|off [--message <id>] [--request-file <file> | --person-words <text>]",
  },
  "merge-status": { name: true, options: [], usage: "unit merge-status <unit>" },
  merged: {
    name: true,
    options: ["repo", "pull-request", "message", "request-file", "person-words"],
    usage: "unit merged <unit> --repo <repo> [--pull-request <n>] [--message <id>] (--request-file <file> | --person-words <text>)",
  },
  participate: { name: false, options: [], usage: "unit participate" },
  pin: { name: true, options: [], usage: "unit pin <unit>" },
  "plan-change": { name: false, word: "keep|take-out", options: ["tip"], usage: "unit plan-change keep|take-out --tip <plan commit>" },
  propose: {
    name: false,
    options: ["input", "file", "request-file", "person-words"],
    usage: "unit propose --input <file it was approved with> [--file <changed text>] " +
      "[--request-file <file> | --person-words <text>]",
  },
  publish: {
    name: true,
    options: ["include"],
    switches: ["commit"],
    usage: "unit publish <unit> [--commit [--include <path>]...]",
  },
  push: {
    name: false,
    options: ["branch", "remote", "commit-message-file"],
    switches: ["later", "finish-merge", "merge-main", "undo-merge", "put-aside", "replace", "to-fork"],
    usage: "unit push [--branch <name>] [--remote <repo>=<remote>[,<repo>=<remote>...]] [--commit-message-file <file>] " +
      "[--later] [--finish-merge] [--merge-main [--put-aside]] [--undo-merge] [--replace] [--to-fork]",
  },
  rebase: { name: false, options: [], usage: "unit rebase" },
  release: { name: true, options: ["expect-nonce"], usage: "unit release <unit> [--expect-nonce <claim-nonce>]" },
  "send-back": {
    name: true,
    options: ["message", "request-file", "person-words"],
    usage: "unit send-back <unit> [--message <id>] (--request-file <file> | --person-words <text>)",
  },
  share: {
    name: false,
    options: ["commit-message-file", "repo", "tip", "stands"],
    switches: ["plan", "branch", "back", "carry-words", "off-branch", "visible", "main"],
    usage: "unit share [--plan [--repo <name or address>] [--carry-words] [--stands <unit>=here|plan[,<unit>=here|plan...]] " +
      "[--visible | --off-branch [--tip <plan commit>]] [--main]] [--branch | --back] [--commit-message-file <file>]",
  },
  "sign-off": {
    name: true,
    options: ["message", "request-file", "person-words"],
    usage: "unit sign-off <unit> [--message <id>] (--request-file <file> | --person-words <text>)",
  },
  status: { name: false, options: [], usage: "unit status" },
  take: {
    name: true,
    options: ["plan", "home", "space", "home-space", "from", "request-file", "person-words"],
    switches: ["early", "lead-rules"],
    usage: "unit take <unit> (--plan <work id> --from <plan repository address> | --home <record> [--home-space <space>]) [--space <name>] " +
      "[--early] [--lead-rules] [--request-file <file> | --person-words <text>]",
  },
  "turned-down": {
    name: true,
    options: ["repo", "message", "request-file", "person-words"],
    usage: "unit turned-down <unit> --repo <repo> [--message <id>] (--request-file <file> | --person-words <text>)",
  },
};

/**
 * The `unit` noun's verbs, each with whether it takes one word that is not an
 * option (the Unit's name, or the verb's own word). The dispatcher's `unit`
 * route and the `next` line both read this list.
 */
export const UNIT_VERBS: ReadonlyMap<string, boolean> = new Map(
  Object.entries(UNIT_GRAMMAR).map(([verb, grammar]) => [verb, grammar.name || grammar.word !== undefined]),
);

/**
 * The Unit tool's argv when a `next` line is the person's Unit command, else
 * null. It is one by its shape alone: `unit`, one of UNIT_VERBS, and at most
 * the one Unit name that verb takes, as the Unit tool itself reads the rest
 * (`parse`: aidlc-lib.ts parseArgs, which aidlc-unit.ts uses). A word more,
 * the words behind the `--` mark included, is the person's, so the whole line
 * stays theirs (`unit tests for the parser`, `unit pin alpha -- why first`).
 * Kiro IDE's PowerShell hands the whole line over as one argument, which
 * `split` (aidlc-lib.ts splitKiroCommandArgs) reads as a shell would, quotes
 * included. readNextLine is the one caller and hands both readers in, since
 * this module does not load aidlc-lib.ts.
 */
export function unitCommandArgv(
  args: readonly string[],
  split: (line: string) => string[],
  parse: (args: string[]) => { positional: string[] },
): string[] | null {
  const tokens = args.length === 1 ? split(args[0]) : [...args];
  if (tokens[0] !== "unit") return null;
  const takesName = UNIT_VERBS.get(tokens[1] ?? "");
  if (takesName === undefined) return null;
  return parse(tokens.slice(2)).positional.length <= (takesName ? 1 : 0) ? tokens.slice(1) : null;
}

const LAUNCHER_FLAG_VALUES = new Set(["--project-dir"]);
// The dispatcher's global flags: `aidlc` drops them wherever they appear
// before `--`, then routes what remains.
export const LAUNCHER_GLOBAL_FLAGS: ReadonlySet<string> = new Set([
  "--json",
  "--quiet",
  "--no-color",
  "--yes",
  "--offline",
  "--verbose",
]);

export function launcherRouteUsesPin(argv: readonly string[]): boolean {
  const route: string[] = [];
  for (let index = 0; index < argv.length && route.length < 2; index++) {
    const token = argv[index];
    if (LAUNCHER_FLAG_VALUES.has(token)) {
      index++;
      continue;
    }
    if (LAUNCHER_GLOBAL_FLAGS.has(token)) continue;
    route.push(token);
  }
  const [head, noun] = route;
  if (head === "engine") {
    return Boolean(noun && noun !== "--help" && noun !== "-h" && !ACTIVE_ENGINE_GROUPS.includes(noun));
  }
  if (head === "system") {
    return PINNED_SYSTEM_GROUPS.includes(
      noun as (typeof PINNED_SYSTEM_GROUPS)[number],
    );
  }
  return PINNED_TOP_LEVEL_ROUTES.includes(
    head as (typeof PINNED_TOP_LEVEL_ROUTES)[number],
  );
}

type DispatcherWorkspaceNoun = "intent" | "space";

// The intent verbs: the one list the engine's parser here and the library's
// parseWorkspaceCommand both read. A verb is grammar, so it is also a name no
// record or space may take (RESERVED_RECORD_NAME_LIST).
export const INTENT_VERBS: ReadonlySet<string> = new Set([
  "list",
  "switch",
  "create",
  "archive",
  "unarchive",
  "delete",
  "add-repo",
  "remove-repo",
  "set-repos",
  "add-checkout",
  "remove-checkout",
]);
const DISPATCHER_SPACE_VERBS = new Set(["list", "switch", "create"]);

// The two verbs that retire and revive a record without touching its files:
// `archive` moves an in-flight or completed intent to `archived`, `unarchive`
// brings it back to the status it had. `delete`, which takes archived work out
// of the project, is not one of them.
export type IntentLifecycleVerb = "archive" | "unarchive";

export function isIntentLifecycleVerb(token: string | undefined): token is IntentLifecycleVerb {
  return token === "archive" || token === "unarchive";
}

type DispatcherIntentRepoVerb = "add-repo" | "remove-repo" | "set-repos" | "add-checkout" | "remove-checkout";

export type DispatcherWorkspaceCommand =
  | { kind: "list"; noun: DispatcherWorkspaceNoun; json: boolean; all?: true }
  | {
      kind: IntentLifecycleVerb | "delete" | DispatcherIntentRepoVerb;
      noun: "intent";
      name: string;
      rest: string[];
    }
  | {
      kind: "switch";
      noun: DispatcherWorkspaceNoun;
      name: string;
      explicit: boolean;
    }
  | { kind: "create"; noun: "space"; name: string }
  | { kind: "create-intent"; noun: "intent"; rest: string[] }
  | { kind: "help"; noun: DispatcherWorkspaceNoun }
  | {
      kind: "error";
      noun: DispatcherWorkspaceNoun;
      message: string;
    }
  | { kind: "not-workspace" };

function missingDispatcherWorkspaceName(
  noun: DispatcherWorkspaceNoun,
  verb: "switch" | "create" | "space-create" | IntentLifecycleVerb | "delete" | DispatcherIntentRepoVerb,
): DispatcherWorkspaceCommand {
  const usage = verb === "space-create"
    ? "space-create <name>"
    : `${noun} ${verb} ${
      verb === "add-checkout" || verb === "remove-checkout" ? "<path>" : verb === "set-repos" ? "<name,...|--all>" : "<name>"
    }`;
  return {
    kind: "error",
    noun,
    message: `Usage: ${aidlcInvocation()} engine ${usage}`,
  };
}

function isDispatcherWorkspaceNoun(
  token: string | undefined,
): token is DispatcherWorkspaceNoun {
  return token === "intent" || token === "space";
}

function isDispatcherIntentRepoVerb(
  token: string | undefined,
): token is DispatcherIntentRepoVerb {
  return token === "add-repo" || token === "remove-repo" || token === "set-repos" || token === "add-checkout" ||
    token === "remove-checkout";
}

// `intent list [--json] [--all]` / `space list [--json]`: the flags may appear
// in either order after the verb. `--all` (intents only) includes archived
// records, which the default listing hides.
function dispatcherWorkspaceList(
  noun: DispatcherWorkspaceNoun,
  tokens: string[],
): DispatcherWorkspaceCommand {
  const flags = tokens.slice(2);
  const command: DispatcherWorkspaceCommand = {
    kind: "list",
    noun,
    json: flags.includes("--json"),
  };
  if (noun === "intent" && flags.includes("--all")) command.all = true;
  return command;
}

export function parseDispatcherWorkspaceCommand(
  tokens: string[],
): DispatcherWorkspaceCommand {
  const head = tokens[0];
  if (head === "space-create") {
    const name = tokens[1];
    return name === undefined
      ? missingDispatcherWorkspaceName("space", "space-create")
      : { kind: "create", noun: "space", name };
  }
  if (!isDispatcherWorkspaceNoun(head)) return { kind: "not-workspace" };
  const noun = head;
  const verbOrName = tokens[1];
  if (verbOrName === undefined) return { kind: "list", noun, json: false };
  if (verbOrName === "--json" || (noun === "intent" && verbOrName === "--all")) {
    return dispatcherWorkspaceList(noun, [tokens[0], "list", ...tokens.slice(1)]);
  }
  if (verbOrName === "help" || verbOrName === "-h") {
    return { kind: "help", noun };
  }
  if (noun === "intent") {
    if (verbOrName === "list") return dispatcherWorkspaceList(noun, tokens);
    if (verbOrName === "switch") {
      const name = tokens[2];
      // At a shell there is no agent to hand extra words to, so they are a
      // usage error here, never dropped in silence.
      return name === undefined || tokens.length > 3
        ? missingDispatcherWorkspaceName(noun, "switch")
        : { kind: "switch", noun, name, explicit: true };
    }
    if (verbOrName === "create") {
      return { kind: "create-intent", noun, rest: tokens.slice(2) };
    }
    if (isIntentLifecycleVerb(verbOrName) || verbOrName === "delete" || isDispatcherIntentRepoVerb(verbOrName)) {
      const name = tokens[2];
      return name === undefined || (name.startsWith("--") && !(verbOrName === "set-repos" && name === "--all"))
        ? missingDispatcherWorkspaceName(noun, verbOrName)
        : { kind: verbOrName, noun, name, rest: tokens.slice(3) };
    }
  }
  if (noun === "space") {
    if (verbOrName === "list") return dispatcherWorkspaceList(noun, tokens);
    if (verbOrName === "switch") {
      const name = tokens[2];
      // At a shell there is no agent to hand extra words to, so they are a
      // usage error here, never dropped in silence.
      return name === undefined || tokens.length > 3
        ? missingDispatcherWorkspaceName(noun, "switch")
        : { kind: "switch", noun, name, explicit: true };
    }
    if (verbOrName === "create") {
      const name = tokens[2];
      return name === undefined
        ? missingDispatcherWorkspaceName(noun, "create")
        : { kind: "create", noun, name };
    }
  }
  if (
    (noun === "intent" && INTENT_VERBS.has(verbOrName)) ||
    (noun === "space" && DISPATCHER_SPACE_VERBS.has(verbOrName))
  ) {
    return { kind: "error", noun, message: `invalid ${noun} command` };
  }
  if (tokens.length > 2) return missingDispatcherWorkspaceName(noun, "switch");
  return { kind: "switch", noun, name: verbOrName, explicit: false };
}

export function dispatcherWorkspaceUtilityArgv(
  command: DispatcherWorkspaceCommand,
): string[] | null {
  switch (command.kind) {
    case "list": {
      const argv: string[] = [command.noun];
      if (command.json) argv.push("--json");
      if (command.all) argv.push("--all");
      return argv;
    }
    case "archive":
    case "unarchive":
    case "delete":
    case "add-repo":
    case "remove-repo":
    case "set-repos":
    case "add-checkout":
    case "remove-checkout":
      // Lifecycle and repo verbs forward verbatim, trailing flags included:
      // `intent archive <name> --reason <text>`.
      return [command.noun, command.kind, command.name, ...command.rest];
    case "switch":
      return command.explicit
        ? [command.noun, "switch", command.name]
        : [command.noun, command.name];
    case "create":
      return ["space-create", command.name];
    case "create-intent":
      return ["intent-create", ...command.rest];
    case "help":
      return ["help"];
    case "error":
    case "not-workspace":
      return null;
  }
}

export type DispatcherPluginCommand =
  | { kind: "not-plugin" }
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "run"; argv: string[] };

export function parseDispatcherPluginCommand(
  args: string[],
): DispatcherPluginCommand {
  if (args[0] !== "plugin") return { kind: "not-plugin" };
  const verb = args[1];
  if (verb === undefined || verb === "help" || verb === "-h" || verb === "--help") {
    return { kind: "help" };
  }
  const target = verb === "select"
    ? "select-plugins"
    : verb === "list"
    ? "plugin-list"
    : verb === "sync"
    ? "plugin-sync"
    : verb === "validate"
    ? "plugin-validate"
    : verb === "build"
    ? "plugin-build"
    : undefined;
  if (target !== undefined) {
    return { kind: "run", argv: [target, ...args.slice(2)] };
  }
  return {
    kind: "error",
    message: `\`${aidlcInvocation()} engine plugin ${verb}\` is not a plugin command; the plugin commands are select, list, sync, validate and build`,
  };
}

export type NamespaceRouteShape = {
  namespace: string;
  group: string;
  kind: string;
  verbs: readonly string[];
};

export type NamespaceInvocation = {
  file: string;
  line: number;
  source: "aidlc" | "{{INVOKE}}";
  namespace: "engine" | "system";
  noun?: string;
  verb?: string;
  command: string;
  resolves: boolean;
};

function cleanInvocationToken(token: string | undefined): string | undefined {
  return token
    ?.replace(/^[([`"']+/, "")
    .replace(/[\]),.:;\\`"']+$/, "");
}

export function namespaceInvocationResolves(
  routes: readonly NamespaceRouteShape[],
  namespace: "engine" | "system",
  noun: string | undefined,
  verb: string | undefined,
): boolean {
  if (
    !noun ||
    noun === "*" ||
    noun === ".*" ||
    noun === "--help" ||
    noun === "-h" ||
    noun.includes("<") ||
    noun.startsWith("$")
  ) {
    return true;
  }
  const namespaceRoutes = routes.filter((route) => route.namespace === namespace);
  if (
    namespaceRoutes.some((route) =>
      route.group === "top" && route.verbs.includes(noun)
    )
  ) {
    return true;
  }
  const grouped = namespaceRoutes.filter((route) => route.group === noun);
  if (grouped.length === 0) return false;
  if (!verb) return true;
  if (verb.startsWith("<") || verb.startsWith("$")) return true;
  if (verb.startsWith("--")) {
    return grouped.some((route) => route.kind === "routing-only");
  }
  return grouped.some((route) =>
    route.kind === "routing-only" ||
    route.verbs.some((candidate) =>
      candidate === verb ||
      candidate.startsWith(`${verb} `) ||
      candidate.startsWith("<")
    )
  );
}

export function scanNamespaceInvocations(
  file: string,
  value: string,
  routes: readonly NamespaceRouteShape[],
): NamespaceInvocation[] {
  const invocations: NamespaceInvocation[] = [];
  for (const [index, line] of value.split(/\r?\n/).entries()) {
    const invocation =
      /(\baidlc|\{\{INVOKE\}\})\s+(engine|system)(?:\s+([^\s`"'|;&(){}]+))?(?:\s+([^\s`"'|;&(){}]+))?/g;
    for (const match of line.matchAll(invocation)) {
      const source = match[1] === "aidlc" ? "aidlc" : "{{INVOKE}}";
      const namespace = match[2] as "engine" | "system";
      const noun = cleanInvocationToken(match[3]);
      const verb = cleanInvocationToken(match[4]);
      invocations.push({
        file,
        line: index + 1,
        source,
        namespace,
        noun,
        verb,
        command: [source, namespace, noun, verb].filter(Boolean).join(" "),
        resolves: namespaceInvocationResolves(routes, namespace, noun, verb),
      });
    }
  }
  return invocations;
}

// Every spelling of a human-presence switch gets this refusal: the dispatcher's
// `config set guard.human-presence` and the utility's `--guard.human-presence`.
export const HUMAN_PRESENCE_NO_SWITCH =
  "Human presence cannot be switched off: it is how AIDLC knows an approval or an answer came from a real person, " +
  "so reply in the chat yourself. For a supervised session where nobody can reply, launch the CLI with " +
  "AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1 set.";

export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  unavailable: 3,
  integrity: 4,
  actionNeeded: 5,
} as const;

export type OutputMode = "human" | "quiet" | "json";

export type CommandResult = {
  ok: boolean;
  code: number;
  status: string;
  message: string;
  data?: unknown;
  remediation?: string;
};

export type GlobalOptions = {
  mode: OutputMode;
  color: boolean;
  yes: boolean;
  offline: boolean;
  verbose: boolean;
};

export function globalOptions(argv: readonly string[]): GlobalOptions {
  configureColor(argv);
  return {
    mode: argv.includes("--json") ? "json" : argv.includes("--quiet") ? "quiet" : "human",
    color: colorEnabled(process.stdout),
    yes: argv.includes("--yes"),
    offline: argv.includes("--offline") || process.env.AIDLC_OFFLINE === "1",
    verbose: argv.includes("--verbose"),
  };
}

export function valueAfter(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}

export function valuesAfter(argv: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      values.push(argv[++i]);
    }
  }
  return values;
}

export function emitResult(result: CommandResult, options: GlobalOptions): void {
  if (options.mode === "json") {
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, ...result })}\n`);
  } else if (options.mode === "quiet") {
    const output = result.ok ? result.message : (result.remediation ?? result.message);
    if (output) process.stdout.write(`${output}\n`);
  } else {
    if (result.ok) {
      process.stdout.write(`${result.message}\n`);
    } else if (result.code === EXIT.actionNeeded) {
      process.stdout.write(`action: ${result.message}\n`);
    } else {
      process.stdout.write(`${errorLabel("error:", process.stdout)} ${result.message}\n`);
    }
    if (result.remediation) {
      process.stdout.write(
        `${
          result.status === "usage"
            ? heading("usage:", process.stdout)
            : fixLabel("fix:", process.stdout)
        } ${result.remediation}\n`,
      );
    } else if (result.status === "usage") {
      process.stdout.write(
        `${heading("usage:", process.stdout)} rerun with --help for valid usage\n`,
      );
    }
  }
  process.exitCode = result.code;
}

export function usage(message: string, remediation?: string): CommandResult {
  return { ok: false, code: EXIT.usage, status: "usage", message, remediation };
}

export function failure(
  message: string,
  code: number = EXIT.failure,
  remediation?: string,
): CommandResult {
  return { ok: false, code, status: "failed", message, remediation };
}

export function success(message: string, data?: unknown): CommandResult {
  return { ok: true, code: EXIT.ok, status: "ok", message, data };
}

// Reads one answer from the terminal. Bun's global `prompt()` returns `null`
// for an empty line, which makes "press Enter to accept the default"
// indistinguishable from a cancelled prompt. This reader returns `""` for an
// empty line and `null` only when the input is closed (EOF), so callers can
// treat Enter as "accept the default" and EOF as "cancel". It reads one byte at
// a time so nothing past the newline is consumed from the input. A command
// whose stdout carries its JSON result asks on stderr.
export function readTerminalLine(
  label: string,
  fd = 0,
  out: { write(text: string): unknown } = process.stdout,
): string | null {
  out.write(`${label} `);
  const bytes: number[] = [];
  const byte = Buffer.alloc(1);
  let sawNewline = false;
  let sawEof = false;
  while (!sawNewline && !sawEof) {
    let read: number;
    try {
      read = readSync(fd, byte, 0, 1, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") {
        Bun.sleepSync(10);
        continue;
      }
      if (code === "EOF") {
        sawEof = true;
        continue;
      }
      throw error;
    }
    if (read === 0) {
      sawEof = true;
    } else if (byte[0] === 0x0a) {
      sawNewline = true;
    } else {
      bytes.push(byte[0]);
    }
  }
  if (sawEof && bytes.length === 0) return null;
  return Buffer.from(bytes).toString("utf-8").replace(/\r$/, "");
}

// Plugin Markdown is projected at compose/sync time, not by the packager, so it
// gets the same invocation tokens core prose does, for the channel this tree
// was projected for (native `aidlc`, or the copy channel's bun dispatcher).
export function projectInvocationTokens(text: string, harnessDir: string): string {
  const invoke = aidlcInvocation();
  const toolPrefix = invoke === "aidlc" ? `${TRUSTED_COMMAND_PREFIX} ` : `${bunLaunchFor(harnessDir)} ${harnessDir}/tools/`;
  // Token names are assembled, not written whole: the packager would otherwise
  // project the literals in this file's own source.
  const token = (name: string): string => `{{${name}}}`;
  return text
    .replaceAll(token("HARNESS_DIR"), harnessDir)
    .replaceAll(token("INVOKE"), invoke)
    .replaceAll(token("TOOL_PREFIX"), toolPrefix)
    .replaceAll(token("TRUSTED_NAMESPACE"), TRUSTED_ROUTE_NAMESPACE);
}
