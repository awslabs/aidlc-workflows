// scripts/manifest-types.ts — the shared contract every harness/<name>/manifest.ts
// implements, consumed by scripts/package.ts.
//
// A manifest is DATA: how to project the harness-neutral core/ tree into one
// dist/<name>/<harnessDir>/ tree. The only CODE a harness may contribute is an
// optional emit() plugin (codex's config.toml / hooks.json / agent TOMLs /
// skills tree) — structural divergence that no declarative row can express.

import type { OnboardingFills } from "./onboarding.ts";

/** A single core dir projected from core/<src> into <harnessDir>/<dst>. */
export type DirMap = { src: string; dst: string };

/**
 * An authored harness file copied from harness/<name>/<src> into the dist tree.
 * By default <dst> is relative to <harnessDir>/ (e.g. .kiro/skills/aidlc/SKILL.md).
 * Set projectRoot:true to land it at the dist tree ROOT instead, beside the
 * harness dir (e.g. dist/kiro/AGENTS.md) — Kiro/Codex put AGENTS.md there.
 * Set copyOnly:true for a file only the copy runtime (dist/<name>/) ships,
 * such as Cursor's copy installer: the native projection, and so
 * `aidlc config`, leaves it out.
 */
export type FileMap = { src: string; dst: string; projectRoot?: boolean; copyOnly?: boolean };

/**
 * Context handed to a harness emit() plugin. Everything it needs to write
 * per-shell emissions (codex config.toml, hooks.json, agent TOMLs, the
 * .agents/skills tree) without reaching back into the packager internals.
 */
export type EmitContext = {
  /** Absolute path to the repo root. */
  repoRoot: string;
  /** Absolute path to core/ (the harness-neutral source). */
  coreRoot: string;
  /** Absolute path to harness/<name>/ (this harness's authored surfaces). */
  harnessRoot: string;
  /** Manifest harness name used by native adapter routes. */
  harnessName: string;
  /** Absolute path to the dist tree root for this harness (e.g. <repo>/dist/codex). */
  distRoot: string;
  /** The harness directory name (".claude" | ".kiro" | ".codex" | ".aidlc" | ".cursor"). */
  harnessDir: string;
  /** Route-table-derived namespace trusted by native host permission surfaces. */
  trustedRouteNamespace: string;
  /** Substitute {{HARNESS_DIR}} → this harness's dir in a prose string. */
  substituteToken: (s: string) => string;
  /**
   * The pack-time tier cap the packager resolved (AIDLC_TIER_CAP env var
   * over the core/memory tier_cap: layers), passed through so emit-owned
   * projections use the SAME cap as every declarative projection - the emit
   * plugin must not re-resolve it.
   */
  tierCap: "judgment" | "balanced" | "templated" | null;
};

/**
 * Render neutral onboarding from core/templates/onboarding.md and native setup
 * from core/templates/onboarding-harness.md with this harness's fills.
 * Without harnessDst, both parts are concatenated into dst.
 */
export type OnboardingSpec = {
  /** Destination filename, e.g. "CLAUDE.md" or "AGENTS.md". */
  dst: string;
  /** Land at the dist tree root (beside the harness dir) instead of inside it. */
  projectRoot?: boolean;
  /** Harness-tree-relative destination for native setup; dst then stays neutral. */
  harnessDst?: string;
  /** This harness's slot/invoke fills (imported by the manifest). */
  fills: OnboardingFills;
};

export type RootIntegration = {
  /** Project-root path emitted by this distribution. */
  path: string;
  /**
   * Merge policy used by `aidlc config`; never inferred from the filename.
   * jsonc-settings edits a team's JSONC settings file in place: it adds each
   * shipped top-level key that is absent, never changes a key someone else
   * set, and keeps other keys, comments, and layout. json-entries does the
   * same at any depth for a team's JSON file (opencode.json): AI-DLC's values
   * and array strings are added when absent and followed or removed only
   * while unchanged; its part ships in root-blocks, and a copy leaves the file
   * out.
   */
  policy: "managed-block" | "json-map" | "json-array" | "whole-file" | "jsonc-settings" | "json-entries";
  /** Stable marker identity for managed-block integrations. */
  marker?: string;
  /**
   * union combines line-set content across installed harnesses (.gitignore).
   * identical declares byte-identical content every declaring harness ships,
   * so any of them may own the block. Absence is exclusive.
   */
  shared?: "union" | "identical";
  /** Top-level object key merged for json-map integrations. */
  jsonKey?: string;
  /**
   * Optional integrations may be omitted by an init mode such as --mcp none,
   * or by the copy runtime, which leaves out editor-owned jsonc-settings files.
   */
  optional?: boolean;
  /**
   * Exact historical signatures that `aidlc config` may adopt as framework-owned.
   * Unknown or locally modified legacy content remains project-owned or conflicts.
   */
  legacySignatures?: {
    /** SHA-256 hashes of exact unmarked files safe to wrap or replace. */
    wholeFileHashes?: string[];
    /** Canonical JSON value hashes, keyed by entry below jsonKey. */
    jsonEntryHashes?: Record<string, string[]>;
  };
};

export type NativeRootIntegration = RootIntegration & (
  | {
      /** Authored file below harness/<name>/ copied into each native projection. */
      src: string;
      content?: never;
    }
  | {
      /** Harness-formatted generated content supplied directly to the native projection. */
      content: string;
      src?: never;
    }
);

export type HarnessManifest = {
  /** Harness name; matches the dist/<name>/ and harness/<name>/ dir. */
  name: string;
  /** User-facing product name used by lifecycle output. */
  productName: string;
  /**
   * The name the harness lists show instead of productName, for a harness
   * told apart from another of the same product (Kiro CLI's v2 engine).
   */
  choiceName?: string;
  /** What the harness lists show beside the name: which tools and engine it runs on. */
  choiceNote?: string;
  /** Exact host action printed after `aidlc config` completes. */
  configNextStep: string;
  /**
   * Lines the first-run wizard prints under "Start your first workflow",
   * instead of its default open-then-/aidlc pair. An empty string prints a
   * blank line.
   */
  firstRunSteps?: string[];
  /**
   * How the person starts a clean chat in this host, said once when new work
   * starts beside other work in a chat ("To start this in a clean chat
   * instead, <text>."). Only the person's own step, in the host's own words;
   * `<entry>` is filled in. `inHost` gives one host this tree runs in its own
   * step, told apart as `hookActivation.missedReplyInHost` is. Absent: the
   * offer is not made.
   */
  newChatStep?: { text: string; inHost?: { env: string[]; text: string } };
  /**
   * Lower-case name of this harness's own VS Code-based editor, for an editor
   * with no CLI to probe. When `aidlc config` runs in that editor's terminal
   * (TERM_PROGRAM is exactly this name, or the git askpass helper in
   * VSCODE_GIT_ASKPASS_NODE is the editor's executable), first-run setup
   * offers this harness first.
   */
  editorTerminalApp?: string;
  /**
   * For a tree two hosts run, one an editor and one a CLI: `configNextStep`
   * and `firstRunSteps` worded for the CLI, used instead when a supported CLI
   * of this harness (its probe's version floor) is on an absolute PATH entry
   * and `aidlc config` runs neither in a shell `env` names (read like
   * `hookActivation.missedReplyInHost`) nor in the terminal of the editor its
   * `TERM_PROGRAM=<name>` entry names (that TERM_PROGRAM, or the git askpass
   * helper, as for `editorTerminalApp`).
   * `hookActivation.notRunYetCliFirst` is doctor's line chosen the same way.
   */
  cliFirst?: { env: string[]; configNextStep: string; firstRunSteps: string[] };
  /**
   * For a host that runs no project hooks until the person acts (for example
   * trusts the folder and reloads the window, or starts the engine that reads
   * this tree's hook registrations): what to tell them.
   */
  hookActivation?: {
    /**
     * Doctor's fix when the hooks are not running: only the person's own
     * step, in the tool's words. `<entry>` and `<folder>` are filled in.
     */
    recovery: string;
    /**
     * Sentence added to the engine's attended "no new human reply" refusals,
     * unless `agentStep` gives that sentence instead (the hooks never ran here).
     */
    missedReply?: string;
    /**
     * `missedReply` for one host this tree runs in, told apart by environment
     * variables that host sets for the agent's shell commands (any one: a
     * `NAME` entry matches when it is set, a `NAME=value` entry when it holds
     * that value, in any case; a `NAME=value` variable holding another value
     * rules the host out). Without them, `missedReply` stands.
     */
    missedReplyInHost?: { env: string[]; text: string };
    /**
     * Set when a session can run without this tree's hooks after they ran in
     * an earlier one, so a reply can go unrecorded even with a heartbeat on
     * record. A host with `missedReply` is one already.
     */
    missesReplies?: true;
    /**
     * Doctor's fix when no hook heartbeat exists yet. Set only when this
     * harness's hooks leave a heartbeat on every chat message, the first one
     * before any workflow included; doctor then warns with this text instead
     * of passing, and with `agentStep` the first `next` stops when there is
     * none. `<entry>` and `<folder>` are filled in.
     */
    notRunYet?: string;
    /**
     * `notRunYet` worded for this harness's CLI, used instead on the terms
     * `cliFirst` states, with this `env`. Set beside `cliFirst`.
     */
    notRunYetCliFirst?: { env: string[]; text: string };
    /**
     * Sentence the engine adds to every directive's change_notices while this
     * workflow has started a stage but no hook heartbeat exists. Set only when
     * a hook on the agent's own shell command leaves a heartbeat in the record
     * before the engine runs, so an install whose hooks run never sees it.
     */
    notRunInWorkflow?: string;
    /**
     * What the agent does itself, then the one line it shows the person, when
     * this harness's hooks are not running (the person's lines quoted
     * exactly). `next` stops with it before any work, the refusal for a reply
     * that was not recorded carries it, and a save-again refusal of the summary
     * evidence gives it in place of the save, with no question waiting. Set
     * only when a hook on the agent's own shell command leaves a heartbeat in
     * the record before the engine runs, even with its own check switched off,
     * so a record with stage progress and no heartbeat at all proves the hooks
     * did not run.
     * `<entry>`, `<folder>` and `<next>` are filled in. `<next>` is the
     * engine's `next` command in backticks; in `next`'s stop it is fixed
     * words saying to run the stopped command again, so its request is kept.
     */
    agentStep?: string;
    /**
     * `agentStep` for one host this tree runs in, told apart the same way as
     * `missedReplyInHost` (environment variables of the agent's shell). An
     * agent given one line per tool can show the wrong one, so each host gets
     * its own line alone. Without them, `agentStep` stands.
     */
    agentStepInHost?: { env: string[]; text: string };
    /**
     * The project file `agentStep` has the agent change, relative to the
     * project. When it, or a folder on the way to it, is a link, or it is
     * not one plain file, the agent changes nothing and shows the person
     * `recovery` instead.
     */
    agentStepEdits?: string;
    /**
     * The project JSON file this host reads AI-DLC's hook registrations from,
     * relative to the project, and the line the person is shown instead of
     * `agentStep` while it is missing (`missing`), is not valid JSON
     * (`invalid`) or registers none of AI-DLC's hooks (`unwired`): no setting
     * brings those hooks back. `<repair>` is doctor's command that puts them
     * back; `<entry>` and `<folder>` as in `agentStep`.
     */
    registration?: { file: string; missing: string; invalid: string; unwired: string };
    /**
     * The line the person is shown instead of `agentStep`, and doctor's fix
     * instead of `recovery` and `notRunYet`, when the host started this chat
     * in a folder inside the project, where no setting brings its hooks back.
     * The engine knows that folder only from the host's own record of the
     * running chat, read only and only that field (aidlc-lib.ts
     * hostChatStartFolder: Claude Code's sessions/<pid>.json, Codex's rollout
     * session record); with no such record the usual lines stand.
     * `<entry>` and `<folder>` as in `agentStep`.
     */
    startedInsideProject?: string;
  };
  /** The harness directory the token substitutes to (".claude" | ".kiro" | ".codex" | ".aidlc" | ".cursor" | ".devin"). */
  harnessDir: string;
  /** Explicit project-root reconciliation policies consumed by `aidlc config`. */
  rootIntegrations: RootIntegration[];
  /** Exact signatures of earlier shipped files without an install record, keyed by project-relative path. */
  legacyManagedFileHashes?: Record<string, string[]>;
  /** Native-invocation-only project-root integrations such as host trust seeds. */
  nativeRootIntegrations?: NativeRootIntegration[];
  /**
   * Project-root-relative path to the emitted orchestrator SKILL.md. Defaults
   * to <harnessDir>/skills/aidlc/SKILL.md; emit-owned harnesses that place
   * skills elsewhere declare their emitted location explicitly (for example
   * Codex under .agents/skills/).
   */
  orchestratorSkillPath?: string;
  /**
   * Which tier-projection flavor this harness's agent surfaces use
   * (core/tools/aidlc-tiers.ts TIER_PROJECTIONS column). Declared here so a
   * new harness picks its projection shape in its manifest - the packager
   * never infers it from the harness name.
   */
  tierFlavor: "claude" | "codex" | "kiro" | "opencode" | "copilot" | "cursor" | "devin";
  /**
   * Kiro rows only: which tree layout this row ships. `agent-v1` is the Kiro CLI
   * agent-JSON layout (JSON agents with hooks embedded in them); `kas` is the
   * layout Kiro IDE 1.x and Kiro CLI v3 run (Markdown agents and standalone
   * `.kiro/hooks/*.json`). Written to harness.json so code that depends on the
   * layout reads it from the installed tree instead of from the row name.
   */
  kiroLayout?: "agent-v1" | "kas";
  /**
   * Kiro `agent-v1` rows only: text the packager appends to every hook command
   * in the row's `agents/*.json`, so the shell the host starts each hook in
   * hands the hook's own exit code back. The authored JSON carries the command
   * without it.
   */
  hookCommandSuffix?: string;
  /** core/<src> → <harnessDir>/<dst> projections. */
  coreDirs: DirMap[];
  /** harness/<name>/<src> → <harnessDir>/<dst> authored-file copies. */
  harnessFiles: FileMap[];
  /**
   * Per-file YAML frontmatter lines appended (before the closing `---`) to
   * core-projected .md files - the seam for a harness-NATIVE frontmatter
   * field that must not ship to other harnesses, declared as manifest DATA
   * instead of forking the whole core file. `file` is the harness-relative
   * output path (e.g. "agents/aidlc-composer-agent.md"). The packager errors
   * on an unmatched file (typo guard), a missing frontmatter block, and a
   * key the core file already declares (so core later adding the key is a
   * loud conflict, never a silent double). Example: Kiro resolves a delegated
   * subagent's tool grants from the agent .md frontmatter
   * (`tools: ["read", "write", "shell"]`), not from the CLI row's
   * agent-v1 JSON - without the injected line a delegate runs toolless.
   */
  frontmatterAdditions?: Array<{ file: string; lines: string[] }>;
  /**
   * The frontmatter lines a plugin's agent gets in place of frontmatterAdditions,
   * which reach core's agents only: the dispatch surface of a persona with no
   * role of its own. The packager writes them as the frontmatter of
   * <harnessDir>/tools/data/plugin-agent.md, so the native release's rewrites
   * reach them as they reach the personas, and the plugin compose hook adds
   * them to every agent a plugin ships (each key the agent does not declare).
   */
  pluginAgentFrontmatter?: string[];
  /**
   * Exact text the native release swaps in before its generic invocation
   * rewrite, for projected content whose copy-channel spelling has no
   * mechanical native form. Each `from` must occur in the native projection;
   * the `to` text is skipped by the projected-invocation check, so it must be
   * generated from the route table rather than written as prose.
   * Example: kiro-ide's persona shell deny, whose copy-channel rule is keyed on
   * `bun .kiro/tools/…` and whose native rule on the `aidlc engine` routes.
   */
  nativeReplacements?: Array<{ from: string; to: string }>;
  /**
   * Harness-native YAML fields appended to every generated stage/scope runner
   * skill. The packager persists these in tools/data/harness.json so runner
   * regeneration during plugin composition applies the same host contract.
   */
  runnerFrontmatterAdditions?: string[];
  /**
   * How to render this harness's neutral and harness-specific onboarding.
   * null when the harness generates it elsewhere or ships none.
   */
  onboarding?: OnboardingSpec | null;
  /** Rename core's rules/ dir to this (kiro: "steering", codex: "aidlc-rules", claude: null). */
  rulesRename: string | null;
  /**
   * DocumentKB text extractors, keyed by MIME type, emitted into
   * <harnessDir>/tools/data/harness.json. ABSENT by default in every harness —
   * with no entry the tool probes `pdftotext` on PATH and degrades to
   * `extractor_unavailable`, so this is an override, never a requirement.
   *
   * It has to be PACKAGER-owned rather than hand-edited: writeHarnessData()
   * builds a FRESH object, so a hand-added field is erased on the next build.
   * A team needs its extractor choice authored in the repository so it reaches
   * every generated release, which rules out the runtime-written path too —
   * that one targets a different, install-local file.
   *
   * `argv` is an array, never a shell string: the value becomes a process
   * invocation, and `$IN` is the only substitution.
   */
  documentExtractors?: Record<string, { argv: string[]; timeoutMs?: number }> | null;
  /**
   * The largest directive, in UTF-8 bytes, the engine may print as one shell
   * result on this host, for a host that keeps less of a result than the
   * engine's common 28 KiB cap. Emitted into <harnessDir>/tools/data/harness.json
   * and read by the engine, which then keeps stage rules inline only while they
   * fit and cuts load-steering parts to fit. A native engine also takes it from
   * its own runtime for a project whose harness.json predates the field, and
   * caps a larger project value at it; a project with several harnesses
   * installed takes the smallest. A larger value
   * is ignored. Size it below the host's cut with room for the trailing
   * newline: a UTF-8 byte count is never below the character count.
   */
  directiveMaxBytes?: number;
  /**
   * How many options this host's structured-question box shows besides its own
   * Other row, for a box that shows fewer than five. The questions file letters
   * each question's options from A to that letter before `X. Other`, so the
   * agent puts every question in the box whole: the packager writes the letters
   * into core prose for `{{OPTION_LETTERS}}`. Absent: A-E, the method's own
   * five. The number is the one the harness's question-rendering annex names.
   */
  questionOptions?: number;
  /**
   * The host's status line setting that shows AI-DLC's progress, in the host's
   * own settings shape. Emitted into <harnessDir>/tools/data/harness.json, never
   * into a settings file the host reads: the engine writes it into the person's
   * own settings only when they choose it (Claude Code: the project's
   * .claude/settings.local.json), so the status line they set up stays theirs.
   * Codex has no per-person project file: its `items` go into the project's
   * shared .codex/config.toml `[tui] status_line` only when someone chooses it.
   */
  statusLine?: { type: "command"; command: string } | { items: string[] };
  /**
   * For a host whose own stop event records every dispatched agent's finish
   * (the log-subagent hook's SUBAGENT_COMPLETED row) before the agent that
   * dispatched it sees the result, so a review recorded with no agent finished
   * since its request was recorded before any reviewer finished. `env` names
   * the variables that host sets in its agent's shell (as `NAME`, or
   * `NAME=value`), so a command another host runs in the same project is not
   * taken for it. Emitted into <harnessDir>/tools/data/harness.json. Declare it
   * only after a live check shows the row lands before the result: a host that
   * writes it later, or not for every dispatch, would make the engine tell the
   * person no reviewer finished a review one did.
   */
  agentFinishRecorded?: { env: string[] };
  /**
   * The variables this host sets in every command its agent runs, read like
   * `hookActivation.missedReplyInHost`'s `env`. In a project with more than one
   * harness installed, the native engine runs a command on the harness whose
   * marks it carries, so each tool gets its own steps; with no harness's marks,
   * or several, it runs on the first one installed and names no tool's step.
   * Name only variables the host itself sets for its agent, never one a person's
   * own terminal carries (an editor's TERM_PROGRAM), or a tool started there would
   * read as this host. Emitted into <harnessDir>/tools/data/harness.json.
   */
  hostShell?: { env: string[] };
  /**
   * Skip the packager's standard runner-gen step (write + scopes into
   * <harnessDir>/skills/). Codex sets this: it ships NO skills inside
   * <harnessDir>/skills/ — the whole skill set (orchestrator, stage/scope
   * runners, session skills) is emitted into .agents/skills/ by emit.ts, which
   * composes runner-gen's render fns itself. Graph compile still runs (codex
   * needs the compiled .codex/tools/data/*.json). Claude/Kiro leave this false.
   */
  skipRunnerGen?: boolean;
  /**
   * Optional per-shell emission plugin (codex, copilot and opencode today). It always writes
   * into ctx.distRoot; under --check the packager invokes it in two independent
   * temporary roots and compares the complete generated trees.
   */
  emit: ((ctx: EmitContext) => void) | null;
  /**
   * How AIDLC plugins project into THIS harness (the hybrid delivery seam).
   * Optional: when omitted, the packager derives a sensible default from
   * `harnessDir` (manifestDir = "<harnessDir>-plugin", kind = "store"), so a
   * NEW harness added per the one-core-many-harnesses promise automatically
   * gets a plugin projection instead of being silently skipped. A harness with
   * no host plugin store uses a folder-drop projection: Kiro CLI sets kind
   * "kiro" and relies on the explicit composer, while Kiro IDE sets kind
   * "kiro-ide" for its v2 SessionStart registration. Cursor sets kind "cursor"
   * for its flat camelCase hook schema.
   */
  plugin?: {
    /** Host plugin-manifest dir name (for example ".claude-plugin" or ".cursor-plugin"). */
    manifestDir: string;
    /**
     * Where the host reads a plugin catalogue (`marketplace.json`) when the
     * person adds the projection as a marketplace. Defaults to `manifestDir`.
     */
    marketplaceDir?: string;
    /**
     * Whether the host adds a folder of plugins as one marketplace from that
     * catalogue, so AI-DLC's own plugins share one there. Defaults to true for
     * "store" and "cursor" kinds; a folder drop has no catalogue.
     */
    hostCatalogue?: boolean;
    /** Host-specific plugin hook projection shape. */
    kind: "store" | "kiro" | "kiro-ide" | "cursor";
    /**
     * Additional project-root surfaces emitted outside harnessDir that compose
     * must copy into a disposable plugin-test candidate.
     */
    installRoots?: string[];
  };
};
