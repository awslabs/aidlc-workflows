#!/usr/bin/env bun
import { settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { existsSync, readdirSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CONFIG_SECTIONS,
  CORE_COMMAND_WORDS,
  dispatcherWorkspaceUtilityArgv,
  type HookGroupMember,
  hookGroupMembers,
  HUMAN_PRESENCE_NO_SWITCH,
  LAUNCHER_GLOBAL_FLAGS,
  launcherRouteUsesPin,
  nextFlagTakesFollowing,
  parseDispatcherPluginCommand,
  parseDispatcherWorkspaceCommand,
  PLUGIN_COMMAND_NAME_RE,
  type RouteNamespaceName,
  TRUSTED_ROUTE_NAMESPACE,
  UNIT_GRAMMAR,
  UNIT_VERBS,
} from "./aidlc-command.ts";
import {
  cmd,
  configureColor,
  dim,
  errorLabel,
  fixLabel,
  heading,
  tipLabel,
} from "./aidlc-color.ts";
import { AIDLC_VERSION } from "./aidlc-version.ts";
import { readStdinText } from "./aidlc-stdin.ts";
import {
  aidlcInvocation,
  bunLaunchFlags,
  LAUNCHED_WITHOUT_CONFIG_ENV,
  launchedWithConfig,
  discoverProjectHarnesses,
  enclosingProjectDir,
  isCompiledExecutable,
  kiroTreeLayout,
  packagedHarnessRoot,
  discoverableRuntimeHarness,
  keepRuntimeHarnessPin,
  pinRuntimeHarness,
  resolveHarnessPath,
  resolveSkillsPath,
  runtimeHarnessDir,
  hookSessionProjectDir,
  moduleProjectDir,
  normalizeDriveLetter,
  runtimeProjectDir,
  runtimeProjectDirFrom,
  runtimeHarnessName,
  typedHarnessHosts,
} from "./aidlc-runtime-paths.ts";

type Classification = "passthrough" | "translation" | "stub" | "routing-only" | "help";
type RouteKind =
  | "top-passthrough"
  | "top-prefix"
  | "top-stub"
  | "top-help"
  | "noun-passthrough"
  | "noun-map"
  | "custom"
  | "routing-only";

type HelpLine = {
  command: string;
  summary: string;
};

type HelpSection = {
  label: string;
  forms: readonly string[];
};

type CustomRoute = "workspace" | "config" | "plugin" | "gen";
type RouteOnly = "hook" | "statusline" | "adapter" | "tool-passthrough" | "issue-report";
type Visibility = "public" | "hidden" | "legacy";
type RouteNamespace = RouteNamespaceName;
type ProjectRequirement = "none" | "optional" | "required";
type PinPolicy = "active" | "inspect" | "pinned";
type NetworkPolicy = "forbidden" | "explicit-only" | "interactive-bounded" | "required";
type MutationScope =
  | "none"
  | "project"
  | "machine"
  | "project-and-machine"
  | "user-home";

export type Route = {
  id: string;
  namespace: RouteNamespace;
  group: string;
  kind: RouteKind;
  classification: Classification;
  verbs: readonly string[];
  tool?: string;
  prefix?: readonly string[];
  targets?: Readonly<Record<string, string>>;
  custom?: CustomRoute;
  routeOnly?: RouteOnly;
  visibility: Visibility;
  projectRequirement: ProjectRequirement;
  pinPolicy: PinPolicy;
  networkPolicy: NetworkPolicy;
  mutationScope: MutationScope;
  outputModes: readonly ("human" | "quiet" | "json")[];
  human?: readonly HelpLine[];
  all?: readonly string[];
  helpSummary?: string;
  helpSections?: readonly HelpSection[];
  /** The tool answers `<verb> --help` with that verb's flags (#2449). */
  verbHelp?: true;
};

export type NamespaceHelpOptions = {
  namespace: Exclude<RouteNamespace, "public">;
  usage: string;
  header: string;
  excludedRouteIds?: ReadonlySet<string>;
};

const PUBLIC_ENGINE = {
  namespace: "engine",
  visibility: "hidden",
  projectRequirement: "required",
  pinPolicy: "pinned",
  networkPolicy: "forbidden",
  mutationScope: "project",
  outputModes: ["human", "json"],
} as const;

const HIDDEN_ENGINE = {
  ...PUBLIC_ENGINE,
  visibility: "hidden",
} as const;

type Alias = {
  from: string;
  to: string;
  irregular?: boolean;
};

export const TOOLS = {
  attest: "aidlc-attest.ts",
  audit: "aidlc-audit.ts",
  bolt: "aidlc-bolt.ts",
  devContext: "aidlc-dev-context.ts",
  graph: "aidlc-graph.ts",
  doctor: "aidlc-doctor.ts",
  init: "aidlc-init.ts",
  jump: "aidlc-jump.ts",
  knowledge: "aidlc-knowledge.ts",
  testingPosture: "aidlc-testing-posture.ts",
  learnings: "aidlc-learnings.ts",
  log: "aidlc-log.ts",
  lifecycle: "aidlc-lifecycle.ts",
  machineConfig: "aidlc-machine-config.ts",
  completions: "aidlc-completions.ts",
  orchestrate: "aidlc-orchestrate.ts",
  plugin: "aidlc-plugin.ts",
  runnerGen: "aidlc-runner-gen.ts",
  runtime: "aidlc-runtime.ts",
  reviewBrief: "aidlc-review-brief.ts",
  sensor: "aidlc-sensor.ts",
  sensorClaimSources: "aidlc-sensor-claim-sources.ts",
  sensorLinter: "aidlc-sensor-linter.ts",
  sensorRequiredSections: "aidlc-sensor-required-sections.ts",
  sensorTraceability: "aidlc-sensor-traceability.ts",
  sensorTypeCheck: "aidlc-sensor-type-check.ts",
  sensorUpstreamCoverage: "aidlc-sensor-upstream-coverage.ts",
  sourceList: "aidlc-source-list.ts",
  state: "aidlc-state.ts",
  swarm: "aidlc-swarm.ts",
  unit: "aidlc-unit.ts",
  utility: "aidlc-utility.ts",
  validate: "aidlc-validate.ts",
  worktree: "aidlc-worktree.ts",
  workspaceSync: "aidlc-workspace-sync.ts",
} as const;

const SENSOR_WORKERS = [
  ["claim-sources", TOOLS.sensorClaimSources],
  ["linter", TOOLS.sensorLinter],
  ["required-sections", TOOLS.sensorRequiredSections],
  ["traceability", TOOLS.sensorTraceability],
  ["type-check", TOOLS.sensorTypeCheck],
  ["upstream-coverage", TOOLS.sensorUpstreamCoverage],
] as const;

export const SLASH_FLAG_ALIASES: readonly Alias[] = [
  { from: "--claim", to: "unit claim", irregular: true },
  { from: "--release", to: "unit release", irregular: true },
  { from: "--status", to: "status" },
  { from: "--doctor", to: "doctor" },
  { from: "--help", to: "help" },
  { from: "--version", to: "version" },
  { from: "--resume", to: "next --resume", irregular: true },
  { from: "--scope", to: "next --scope", irregular: true },
  { from: "config-change", to: "config set", irregular: true },
  { from: "space-create", to: "space create", irregular: true },
];

export const PUBLIC_COMMANDS = [
  "config",
  "doctor",
  "version",
  "update",
  "use",
  "uninstall",
] as const;

type PublicCommand = (typeof PUBLIC_COMMANDS)[number];

const HUMAN_TOP_ROUTE_IDS = new Set([
  "top-doctor",
  "top-version",
  "top-help",
  "top-config",
  "top-update",
  "top-use",
  "top-uninstall",
]);

export const ENGINE_NAMESPACE_HELP: NamespaceHelpOptions = {
  namespace: "engine",
  usage: "engine <noun> <verb> [args]",
  header: "Engine machinery - generated harness surfaces only; not for human scripts:",
  excludedRouteIds: HUMAN_TOP_ROUTE_IDS,
};

export const SYSTEM_NAMESPACE_HELP: NamespaceHelpOptions = {
  namespace: "system",
  usage: "system <noun> <verb> [args]",
  header: "Operations on this user's aidlc installation; never system-wide (root only with --allow-root):",
};

// The unit tool's verbs (UNIT_GRAMMAR, aidlc-command.ts) are routed at both
// doors: `aidlc unit`, which people and scripts type, and `aidlc engine unit`,
// the form aidlcToolInvocation prints for the agent on a native install.
const UNIT_FORMS = Object.values(UNIT_GRAMMAR).map((grammar) => grammar.usage);

// ROUTES_TABLE_START
export const ROUTES: readonly Route[] = [
  {
    id: "top-orchestrate",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["next", "continue", "report", "park", "team-board"],
    tool: TOOLS.orchestrate,
    ...PUBLIC_ENGINE,
    namespace: "public",
    human: [
      { command: "next [args]", summary: "run the next orchestrator action" },
      { command: "report [args]", summary: "render the orchestrator report" },
      { command: "park [args]", summary: "park the current workflow" },
    ],
    all: [
      "next [args]",
      "continue <token>",
      "report [args]",
      "park [args]",
      "team-board [--snapshot] [--space <name>] [--intent <name>]",
    ],
  },
  {
    id: "unit",
    group: "unit",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: [...UNIT_VERBS.keys()],
    tool: TOOLS.unit,
    ...PUBLIC_ENGINE,
    namespace: "public",
    mutationScope: "project",
    all: UNIT_FORMS,
  },
  {
    id: "engine-unit",
    group: "unit",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: [...UNIT_VERBS.keys()],
    tool: TOOLS.unit,
    ...PUBLIC_ENGINE,
    mutationScope: "project",
    all: UNIT_FORMS,
  },
  {
    id: "top-compose",
    group: "top",
    kind: "top-prefix",
    classification: "translation",
    verbs: ["compose"],
    tool: TOOLS.orchestrate,
    prefix: ["next", "compose"],
    ...PUBLIC_ENGINE,
    namespace: "public",
    human: [{ command: "compose [args]", summary: "start composition through orchestrate next compose" }],
    all: ["compose [args]"],
  },
  {
    id: "top-status",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["status"],
    tool: TOOLS.utility,
    ...PUBLIC_ENGINE,
    namespace: "engine",
    mutationScope: "none",
    human: [
      { command: "status [args]", summary: "show the current AIDLC status" },
    ],
    all: ["status [args]"],
  },
  {
    id: "top-recompose",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["recompose"],
    tool: TOOLS.utility,
    ...PUBLIC_ENGINE,
    namespace: "engine",
    human: [
      { command: "recompose [args]", summary: "rerun composition through the utility handler" },
    ],
    all: ["recompose [args]"],
  },
  {
    id: "top-now",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["now"],
    tool: TOOLS.utility,
    ...PUBLIC_ENGINE,
    namespace: "engine",
    mutationScope: "none",
    human: [{ command: "now", summary: "print the current UTC time for a document" }],
    all: ["now"],
  },
  {
    // The installed orchestrator skill, whole. A host command template prints
    // it into itself where the host cuts the skill tool's output (opencode).
    id: "top-skill-text",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["skill-text"],
    tool: TOOLS.utility,
    ...HIDDEN_ENGINE,
    namespace: "engine",
    mutationScope: "none",
    all: ["skill-text [--harness-dir <dir>]"],
  },
  {
    id: "top-doctor",
    namespace: "public",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["doctor"],
    tool: TOOLS.doctor,
    visibility: "public",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "interactive-bounded",
    mutationScope: "project-and-machine",
    outputModes: ["human", "quiet", "json"],
    human: [
      { command: "doctor [--check-updates]", summary: "run environment diagnostics" },
    ],
    all: [
      "doctor [--verbose] [--json] [--quiet] [--check-updates] [--release-base-url <url>] [--ca-bundle <path>] [--offline] [--export] [--output <dir>]",
    ],
  },
  {
    id: "top-version",
    namespace: "public",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["version"],
    tool: TOOLS.utility,
    visibility: "public",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "none",
    outputModes: ["human", "json"],
    human: [{ command: "version [--json]", summary: "print the installed AIDLC version" }],
    all: ["version [--json]"],
  },
  {
    id: "top-help",
    namespace: "public",
    group: "top",
    kind: "top-help",
    classification: "help",
    verbs: ["help"],
    visibility: "public",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "none",
    outputModes: ["human"],
    all: ["help [--all]"],
  },
  {
    id: "top-config",
    namespace: "public",
    group: "top",
    kind: "top-passthrough",
    classification: "translation",
    verbs: ["config"],
    tool: TOOLS.init,
    visibility: "public",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "explicit-only",
    mutationScope: "project-and-machine",
    outputModes: ["human", "quiet", "json"],
    human: [{ command: "config [args]", summary: "configure, pin, or refresh this project" }],
    all: [
      "config [--harness <name>] [--from <path>|--download [--release-base-url <url>] [--ca-bundle <path>]] [--mcp <defaults|none>] [--pin <version>|--unpin] [--dry-run] [--yes] [--json] [--quiet] [--force] [--plan-token <token>] [--project-dir <path>]",
      "config models [--show [--json]|--check|--keep|--reset|--preset <name>|--from <preset|profile> --save-as <name>] [--local|--project|--global]",
      "config models [--deciding-effort <e>] [--reviewing-effort <e>] [--writing-up-effort <e>] [--agent <name> [--effort <e>] [--model <raw-id>]] [--session-model <id>] [--local|--project|--global] [--dry-run] [--yes] [--download [--release-base-url <url>] [--ca-bundle <path>]]",
      "config runtime [--show [--json]|--check|--record-paths|--reset] [--dry-run] [--yes] [--download [--release-base-url <url>] [--ca-bundle <path>]]",
      "config providers [--show [--json]|--check|--reset|--provider <current|amazon-bedrock|other>] [--region <region>] [--profile <profile>] [--opencode-default <yes|no>] [--acknowledge] [--mark-done <id>] [--dry-run] [--yes] [--download [--release-base-url <url>] [--ca-bundle <path>]]",
      "config trust [--show [--json]|--check|--acknowledge|--kiro-workflows <on|off>|--kiro-cli-workflows <on|off>|--kiro-terminal powershell|--reset] [--dry-run] [--yes] [--download [--release-base-url <url>] [--ca-bundle <path>]]",
      "config flags [--show [--json]|--check|--reset] [--default-scope <name>] [--swarm <on|off>] [--hook-debug <on|off>] [--sensor-timeout-ms <n>] [--question-retention-days <days|unlimited>] [--bypass <name>] [--clear-bypass <name>] [--local|--project|--global] [--dry-run] [--yes] [--download [--release-base-url <url>] [--ca-bundle <path>]]",
      "config project [--show [--json]|--check|--reset] [--plugins <names|all>] [--mcp <defaults|none>] [--completions <shell|none>] [--dry-run] [--yes] [--download [--release-base-url <url>] [--ca-bundle <path>]]",
      "config --pin <version> [--from <dir>] [--release-base-url <url>] [--ca-bundle <path>] [--offline]",
      "config --statusline <on|off> [--harness <claude|codex>] [--dry-run] [--json] [--project-dir <path>]",
      "config --unpin",
      "config --channel [stable|preview]",
    ],
  },
  {
    id: "top-update",
    namespace: "public",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["update"],
    tool: TOOLS.lifecycle,
    visibility: "public",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "explicit-only",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    human: [
      { command: "update [args]", summary: "install and activate a framework release" },
    ],
    all: [
      "update [--version <version>] [--channel <stable|preview>] [--from <dir>] [--release-base-url <url>] [--release-api-url <url>] [--ca-bundle <path>] [--offline] [--check|--dry-run] [--yes] [--json|--quiet]",
    ],
  },
  {
    id: "top-rollback",
    namespace: "system",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["rollback"],
    tool: TOOLS.lifecycle,
    visibility: "hidden",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    all: ["rollback [<version>|--version <version>|--list] [--allow-harness-loss] [--yes] [--json|--quiet]"],
  },
  {
    id: "top-use",
    namespace: "public",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["use"],
    tool: TOOLS.lifecycle,
    visibility: "public",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "explicit-only",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    human: [{ command: "use <version>", summary: "select an exact machine release" }],
    all: [
      "use <version> [--from <dir>] [--release-base-url <url>] [--ca-bundle <path>] [--offline] [--yes] [--json|--quiet]",
    ],
  },
  {
    id: "top-uninstall",
    namespace: "public",
    group: "top",
    kind: "top-passthrough",
    classification: "passthrough",
    verbs: ["uninstall"],
    tool: TOOLS.lifecycle,
    visibility: "public",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    human: [{ command: "uninstall [--purge]", summary: "remove the machine installation" }],
    all: ["uninstall [--purge] [--yes] [--allow-root] [--json|--quiet]"],
  },
  {
    id: "top-completions",
    namespace: "system",
    group: "completions",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["<shell>"],
    tool: TOOLS.completions,
    routeOnly: "tool-passthrough",
    visibility: "hidden",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "none",
    outputModes: ["human"],
    all: ["completions <bash|zsh|fish|powershell>"],
  },
  {
    id: "versions-list",
    namespace: "system",
    group: "versions",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["list"],
    tool: TOOLS.lifecycle,
    prefix: ["versions"],
    visibility: "hidden",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "none",
    outputModes: ["human", "quiet", "json"],
    human: [{ command: "versions list", summary: "inspect retained releases" }],
    all: ["list"],
  },
  {
    id: "versions-install",
    namespace: "system",
    group: "versions",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["install"],
    tool: TOOLS.lifecycle,
    prefix: ["versions"],
    visibility: "hidden",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "explicit-only",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    human: [{ command: "versions install", summary: "install a retained release" }],
    all: [
      "install <version> [--from <dir>] [--release-base-url <url>] [--ca-bundle <path>] [--offline] [--dry-run] [--yes] [--json|--quiet]",
    ],
  },
  {
    id: "versions-prune",
    namespace: "system",
    group: "versions",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["prune"],
    tool: TOOLS.lifecycle,
    prefix: ["versions"],
    visibility: "hidden",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    all: ["prune [--yes] [--json|--quiet]"],
  },
  {
    id: "state-passthrough",
    group: "state",
    kind: "noun-passthrough",
    classification: "passthrough",
    tool: TOOLS.state,
    ...HIDDEN_ENGINE,
    verbs: [
      "get",
      "set",
      "set-skeleton-stance",
      "set-construction-iteration",
      "set-construction-checkpoints",
      "set-construction-execution",
      "set-construction-verification-command",
      "checkbox",
      "count",
      "advance",
      "finalize",
      "complete-workflow",
      "gate-start",
      // The review request runs it (aidlc-log.ts, completionChecksHold).
      "completion-checks",
      // A Unit's checkpoint verify and ask run it (aidlc-construction-checkpoints.ts, unitGateChecks).
      "checkpoint-checks",
      "approve",
      "reject",
      "revise",
      "skip",
      "resume",
      "acknowledge-compaction",
      "reuse-artifact",
      "lookup",
      "practices-event",
      "practices-promote",
      "practices-branch",
      "set-unit-ownership",
      "set-unit-gate-rhythm",
      // The engine calls these itself once Delivery Planning records
      // `Construction Iteration: unit-major` with `Unit Ownership: team`: the
      // first two from aidlc-orchestrate.ts spawnState, fold-unit-merge from
      // aidlc-unit.ts runStateFold during `unit land`. Under bun both reach
      // aidlc-state.ts directly, so a missing entry here only ever surfaces on
      // a compiled install, where the engine's own call is refused.
      "refresh-unit-progress",
      "sync-unit-scope-stage",
      "fold-unit-merge",
      "fork",
      "merge",
      "park",
      "unpark",
      "unit",
    ],
    helpSections: [
      {
        label: "records",
        forms: [
          "get",
          "set",
          "set-status",
          "set-skeleton-stance",
          "set-construction-iteration",
          "set-construction-checkpoints",
          "set-construction-execution",
          "set-construction-verification-command",
          "checkbox",
          "count",
          "lookup",
        ],
      },
      {
        label: "lifecycle",
        forms: [
          "init",
          "advance",
          "finalize",
          "complete-workflow",
          "skip",
          "resume",
          "acknowledge-compaction",
          "reuse-artifact",
        ],
      },
      {
        label: "gates",
        forms: ["gate-start", "approve", "reject", "revise"],
      },
      {
        label: "practices",
        forms: ["practices-event", "practices-promote", "practices-branch"],
      },
      {
        label: "fork/merge",
        forms: ["fork", "merge"],
      },
      {
        label: "parking",
        forms: ["park", "unpark"],
      },
    ],
  },
  {
    id: "state-utility",
    group: "state",
    kind: "noun-map",
    classification: "translation",
    verbs: ["set-status", "init"],
    tool: TOOLS.utility,
    ...HIDDEN_ENGINE,
    targets: { "set-status": "set-status", init: "state-init" },
  },
  {
    id: "audit-passthrough",
    group: "audit",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["append", "append-batch", "append-raw", "history", "turns"],
    tool: TOOLS.audit,
    ...HIDDEN_ENGINE,
  },
  {
    id: "audit-renames",
    group: "audit",
    kind: "noun-map",
    classification: "translation",
    verbs: ["fork", "merge"],
    tool: TOOLS.audit,
    ...HIDDEN_ENGINE,
    targets: { fork: "audit-fork", merge: "audit-merge" },
  },
  {
    // Commit provenance. `resolve` is read-only attribution and `anchor` appends
    // a SOURCE_COMMITTED audit event, so the route mutates the project at most.
    // It is a public noun (`aidlc attest resolve`, no engine prefix) because it
    // is invoked by people and pipelines outside a workflow turn, but hidden
    // from the capped top-level help like the other non-`top` public nouns.
    // Never pinned: `attest` is not a PINNED_TOP_LEVEL_ROUTE, and the launcher
    // drift guard compares the two.
    id: "attest",
    group: "attest",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["resolve", "anchor"],
    tool: TOOLS.attest,
    namespace: "public",
    visibility: "hidden",
    projectRequirement: "required",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "project",
    outputModes: ["human", "json"],
    human: [
      { command: "attest <verb>", summary: "resolve commits/diffs to reviewed units; anchor commits" },
    ],
    all: [
      "resolve [commit|--commit <rev>] [--diff <base>..<head>] [--record-ref <ref>] [--require-trust <level>] [--fail-on <statuses>]",
      "anchor [--commit <rev>] [--reconcile]",
    ],
  },
  {
    id: "graph",
    group: "graph",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: [
      "artifacts",
      "producers",
      "consumers",
      "topo",
      "cycles",
      "scope",
      "validate-scope",
      "validate-grid",
      "ars",
      "compile",
      "resolve",
      "export",
    ],
    tool: TOOLS.graph,
    ...HIDDEN_ENGINE,
  },
  {
    id: "runtime",
    group: "runtime",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["compile", "read", "summary", "fragment-fork", "fragment-merge"],
    tool: TOOLS.runtime,
    ...HIDDEN_ENGINE,
  },
  {
    // Contributor introspection: "what already applies to this piece of the
    // framework?" The verbs are the target kinds, so the grammar reads
    // `aidlc engine dev-context stage requirements-analysis`.
    //
    // Engine-namespaced rather than a public top-level verb: the public surface is
    // deliberately six install-lifecycle commands, pinned by an exact-list
    // assertion in t230, and widening the product's front door is a maintainer
    // call. It overrides two HIDDEN_ENGINE defaults because it reads the shipped
    // graph, not a workflow: no configured project is required, and it mutates
    // nothing.
    id: "dev-context",
    group: "dev-context",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["stage", "hook", "tool", "agent", "test"],
    tool: TOOLS.devContext,
    ...HIDDEN_ENGINE,
    projectRequirement: "none",
    mutationScope: "none",
  },
  {
    id: "sensor",
    group: "sensor",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["list", "describe", "fire"],
    tool: TOOLS.sensor,
    verbHelp: true,
    ...HIDDEN_ENGINE,
  },
  {
    id: "swarm",
    group: "swarm",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["prepare", "check", "finalize", "allow-change", "take-over"],
    tool: TOOLS.swarm,
    ...HIDDEN_ENGINE,
  },
  {
    id: "bolt",
    group: "bolt",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["start", "complete", "fail", "abort", "set-autonomy", "checkpoint", "swarm-checkpoint", "dispatch-event", "hold-merge", "release-merge"],
    tool: TOOLS.bolt,
    verbHelp: true,
    ...HIDDEN_ENGINE,
  },
  {
    id: "worktree",
    group: "worktree",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["create", "merge", "discard", "restore", "purge", "list", "verify", "info"],
    tool: TOOLS.worktree,
    verbHelp: true,
    ...HIDDEN_ENGINE,
  },
  {
    id: "jump",
    group: "jump",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["resolve", "execute", "reopen"],
    tool: TOOLS.jump,
    ...HIDDEN_ENGINE,
  },
  {
    id: "log",
    group: "log",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["decision", "answer", "answers", "review", "link", "install", "change"],
    tool: TOOLS.log,
    verbHelp: true,
    ...HIDDEN_ENGINE,
  },
  {
    id: "learnings",
    group: "learnings",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["surface", "persist"],
    tool: TOOLS.learnings,
    ...HIDDEN_ENGINE,
  },
  {
    id: "source",
    group: "source",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["leave-out", "keep"],
    tool: TOOLS.sourceList,
    ...HIDDEN_ENGINE,
  },
  {
    id: "testing-posture",
    group: "testing-posture",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["resolve", "render", "fingerprint", "verify", "begin", "brief", "reply", "restore"],
    tool: TOOLS.testingPosture,
    ...HIDDEN_ENGINE,
  },
  {
    id: "validate",
    group: "validate",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["outputs"],
    tool: TOOLS.validate,
    ...HIDDEN_ENGINE,
  },
  {
    id: "intent",
    group: "intent",
    kind: "custom",
    classification: "translation",
    verbs: ["list", "switch", "<name>", "create", "archive", "unarchive", "delete", "add-repo", "remove-repo", "set-repos", "add-checkout", "remove-checkout"],
    custom: "workspace",
    ...PUBLIC_ENGINE,
    human: [
      {
        command: "intent [list|switch|create|archive|unarchive|delete|add-repo|remove-repo|set-repos|add-checkout|remove-checkout]",
        summary: "list, switch, create, archive, unarchive, or delete intent context; add or remove one of its sibling repos or recorded checkouts, or set exactly which repos it covers",
      },
    ],
    all: [
      "list [--json] [--all]",
      "switch <name>",
      "<name>",
      "create [args]",
      "archive <name> [--reason <text>]",
      "unarchive <name>",
      "delete <name>",
      "add-repo <name> [--path <folder>] [--url <address>] [--reason <text>]",
      "remove-repo <name>",
      "set-repos <name,...> | --all",
      "add-checkout <path>",
      "remove-checkout <path>",
    ],
  },
  {
    id: "space",
    group: "space",
    kind: "custom",
    classification: "translation",
    verbs: ["list", "switch", "<name>", "create"],
    custom: "workspace",
    ...PUBLIC_ENGINE,
    human: [{ command: "space [list|switch|create]", summary: "list, switch, or create a space" }],
    all: ["list", "switch <name>", "<name>", "create <name>"],
  },
  {
    id: "scope",
    group: "scope",
    kind: "noun-map",
    classification: "translation",
    verbs: ["change", "save", "detect", "resolve-env"],
    tool: TOOLS.utility,
    ...PUBLIC_ENGINE,
    targets: {
      change: "scope-change",
      save: "scope-save",
      detect: "detect-scope",
      "resolve-env": "resolve-env-scope",
    },
  },
  {
    id: "config-global",
    namespace: "system",
    group: "config",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["global"],
    tool: TOOLS.machineConfig,
    visibility: "hidden",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    all: ["global <get|set|clear|list>"],
  },
  {
    id: "config",
    group: "config",
    kind: "custom",
    classification: "translation",
    verbs: [
      "set depth",
      "set test-strategy",
      "set review",
      "set guard-policy",
      "set change-control",
      "set sensors",
      "set learnings",
      "set collaborators",
      "set summary-confirmation",
      "set plan-approval",
      "set guard.plan-approval",
      "set guard.review-freeze",
      "set guard.state-transition",
      "set guard.reviewer-scope",
      "get",
      "list",
      "kept",
    ],
    custom: "config",
    ...PUBLIC_ENGINE,
    visibility: "hidden",
    targets: {
      "set depth": "config-change",
      "set test-strategy": "config-change",
      "set review": "config-change",
      "set guard-policy": "config-change",
      // Retired spelling of guard-policy, accepted for one release.
      "set change-control": "config-change",
      "set sensors": "config-change",
      "set learnings": "config-change",
      "set collaborators": "config-change",
      "set summary-confirmation": "config-change",
      "set plan-approval": "config-change",
      "set guard.plan-approval": "config-change",
      "set guard.review-freeze": "config-change",
      "set guard.state-transition": "config-change",
      "set guard.reviewer-scope": "config-change",
      get: "config-get",
      list: "config-list",
      // A Unit's take and carry-on only (keptOnBuild in aidlc-unit.ts): what the chat kept for its next work, put on the build.
      kept: "config-kept",
    },
    human: [
      { command: "config get <key>", summary: "print supported project configuration" },
      { command: "config set <key> <value>", summary: "change supported project configuration" },
      { command: "config list", summary: "list supported project configuration" },
    ],
    all: ["set depth <value>", "set test-strategy <value>", "set review <value>", "set guard-policy <strict|relaxed|off>", "set sensors <on|off>", "set learnings <on|off>", "set summary-confirmation <on|off>", "set guard.<fence> <on|off>", "get <key>", "list"],
  },
  {
    id: "plugin",
    group: "plugin",
    kind: "custom",
    classification: "translation",
    verbs: ["select", "sync", "list", "validate", "build"],
    custom: "plugin",
    ...PUBLIC_ENGINE,
    visibility: "hidden",
    targets: {
      select: "select-plugins",
      sync: "sync",
      list: "list",
      validate: "plugin-validate",
      build: "plugin-build",
    },
    human: [
      { command: "plugin select [names]", summary: "set enabled plugins" },
      { command: "plugin list [--verbose|--json]", summary: "compare installed and composed plugins" },
      { command: "plugin sync [--prune-missing]", summary: "transactionally compose installed plugins" },
      { command: "plugin validate [path] [--with <base-root>]", summary: "validate an authored plugin" },
      { command: "plugin build <harness> [outDir]", summary: "build an authored plugin for a harness" },
    ],
    all: ["select [names]", "sync [--prune-missing] [--yes]", "list [--verbose] [--json]", "validate [path] [--with <base-root>]", "build <harness> [outDir]"],
  },
  {
    // The plugin AUTHORING surface (v2): `aidlc plugin validate` / `aidlc plugin
    // build` / `aidlc plugin test` run against a plugin checkout, which is
    // usually NOT an installed project, so this route is public, unpinned, and
    // carries no project requirement. The installed-plugin lifecycle
    // (select/sync/list) stays on the engine `plugin` noun above. The `test`
    // usage form is that verb's one list of options: its help and the flags
    // its handler accepts are both read from it.
    id: "plugin-author",
    group: "plugin",
    kind: "noun-map",
    classification: "translation",
    verbs: ["validate", "build", "test"],
    tool: TOOLS.utility,
    targets: { validate: "plugin-validate", build: "plugin-build", test: "plugin-test" },
    namespace: "public",
    visibility: "hidden",
    projectRequirement: "none",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "none",
    outputModes: ["human", "json"],
    all: [
      "validate [path] [--with <base-root>]",
      "build <harness> [outDir] [--plugin-root <path>]",
      "test [path] --install <project-root> [--harness <name>] [--with <base-root>] [--json]",
    ],
  },
  {
    // The DocumentKB noun. Unlike `plugin`, the verb IS the subcommand -- these
    // verbs live in their own tool -- so there is no `targets` translation table
    // to keep in step. Only the verbs the tool actually implements are listed:
    // registering a verb the tool would reject turns a clean "unknown verb"
    // error into a confusing one from a layer down.
    id: "knowledge",
    group: "knowledge",
    // `noun-passthrough`, NOT `top-passthrough`: this route's group is
    // "knowledge", and the two resolvers split on group. `resolveTop` only
    // iterates `group === "top"` routes, so it never saw this one; `resolveNoun`
    // did see it but handles only `noun-passthrough`/`noun-map`/`custom`/
    // `routing-only`, so it fell through to "unknown verb". The result was that
    // NO knowledge verb ran through the compiled dispatcher while the tool
    // itself worked perfectly when invoked directly -- which is why the defect
    // survived a review round in which it was reported, claimed fixed, and never
    // executed. The dispatcher test below runs every verb rather than asserting
    // this literal, because reading the route is exactly what missed it.
    kind: "noun-passthrough",
    classification: "passthrough",
    // `read-pdf` and `read-office` are the built-in PDF and Word/Excel/PowerPoint readers' child-process entries in a
    // compiled binary (aidlc-knowledge.ts extractDocument); they are routed but never listed in help.
    verbs: ["onboard", "sync", "list", "show", "associate", "dissociate", "rebind", "summarize", "help", "read-pdf", "read-office"],
    tool: TOOLS.knowledge,
    ...PUBLIC_ENGINE,
    // ONE line in the human help, which is capped at 20 lines: it is a summary
    // for a person deciding what to type, not the surface. Every verb still
    // appears in `help --all` via `all` below.
    human: [
      { command: "knowledge <verb>", summary: "index and read customer documents" },
    ],
    all: [
      "onboard [path ...]", "sync", "list", "show <id>",
      "associate <id> --intent [slug]", "dissociate <id> --intent [slug]",
      "rebind <id> --to <path>",
      "summarize <id> --text-file <path> --source-revision <sha256>",
    ],
  },
  {
    id: "gen",
    group: "gen",
    kind: "custom",
    classification: "translation",
    verbs: ["runners", "runners --check", "runner-list", "runner-scopes", "stage-table", "scope-table"],
    custom: "gen",
    tool: TOOLS.runnerGen,
    ...HIDDEN_ENGINE,
    all: ["runners [args]", "runners --check", "runner-list", "runner-scopes", "stage-table [args]", "scope-table [args]"],
  },
  {
    id: "workspace",
    group: "workspace",
    kind: "noun-map",
    classification: "translation",
    verbs: [
      "detect",
      "reclassify",
      "codekb",
      "codekb-scope-diff",
      "codekb-snapshot",
      "codekb-publish",
      "project-description",
      "document-input",
    ],
    tool: TOOLS.utility,
    ...HIDDEN_ENGINE,
    targets: {
      detect: "detect",
      reclassify: "reclassify",
      codekb: "codekb-path",
      "codekb-scope-diff": "codekb-scope-diff",
      "codekb-snapshot": "codekb-snapshot",
      "codekb-publish": "codekb-publish",
      "project-description": "project-description",
      "document-input": "document-input",
    },
    verbHelp: true,
  },
  {
    id: "review-brief",
    group: "review-brief",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["review", "context", "summary"],
    tool: TOOLS.reviewBrief,
    verbHelp: true,
    ...HIDDEN_ENGINE,
  },
  {
    id: "workspace-sync",
    namespace: "system",
    group: "workspace-sync",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["<args>"],
    tool: TOOLS.workspaceSync,
    routeOnly: "tool-passthrough",
    visibility: "hidden",
    projectRequirement: "required",
    pinPolicy: "pinned",
    networkPolicy: "required",
    mutationScope: "project",
    outputModes: ["human", "quiet", "json"],
    all: ["[--force] [--project-dir <path>]", "--write-manifest [--project-dir <path>]"],
  },
  {
    id: "engine-orchestrate",
    group: "orchestrate",
    kind: "noun-passthrough",
    classification: "passthrough",
    verbs: ["next", "continue", "report", "park", "wait", "team-board"],
    tool: TOOLS.orchestrate,
    ...HIDDEN_ENGINE,
    all: [
      "next [args]",
      "continue <token>",
      "report [args]",
      "park [args]",
      "wait --stage <slug> --for collaborators|artifacts|review [--unit <unit>] [--review-file <path>] [--agent-id <id>] [--timeout <seconds>]",
      "team-board [--snapshot] [--space <name>] [--intent <name>]",
    ],
  },
  {
    id: "engine-orchestrate-help",
    group: "orchestrate",
    kind: "noun-map",
    classification: "translation",
    verbs: ["help"],
    tool: TOOLS.utility,
    targets: { help: "help" },
    ...HIDDEN_ENGINE,
    all: ["help"],
  },
  ...SENSOR_WORKERS.map(([sensorId, tool]): Route => {
    const group = `sensor-${sensorId}`;
    return {
    id: `engine-${group}`,
    namespace: "engine",
    group,
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["<args>"],
    tool,
    routeOnly: "tool-passthrough",
    visibility: "hidden",
    projectRequirement: "required",
    pinPolicy: "pinned",
    networkPolicy: "forbidden",
    mutationScope: "project",
    outputModes: ["human", "quiet", "json"],
  };
  }),
  {
    id: "system-lifecycle",
    namespace: "system",
    group: "lifecycle",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["<command>"],
    tool: TOOLS.lifecycle,
    routeOnly: "tool-passthrough",
    visibility: "hidden",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "explicit-only",
    mutationScope: "machine",
    outputModes: ["human", "quiet", "json"],
    all: [
      "install-apply --from <dir> --version <version> [args]",
      "install-profile --profile <path> --bin-dir <path> [args]",
    ],
  },
  {
    // The issue report's steps, each the skill's script of that name (issueReportScript), run in this process.
    // Doctor's policy for the project and the install, so a report is made wherever doctor runs; the doctor run
    // collect starts has doctor's own.
    id: "issue-report",
    namespace: "engine",
    group: "issue-report",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["collect", "set-version", "hide", "cover", "check", "finish"],
    routeOnly: "issue-report",
    visibility: "hidden",
    projectRequirement: "optional",
    pinPolicy: "active",
    networkPolicy: "forbidden",
    mutationScope: "project",
    outputModes: ["human", "quiet", "json"],
    all: ["collect|set-version|hide|cover|check|finish [the step's own flags]"],
  },
  {
    id: "hook",
    group: "hook",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["<name>"],
    routeOnly: "hook",
    ...HIDDEN_ENGINE,
    all: ["<name>"],
  },
  {
    id: "statusline",
    group: "top",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["statusline"],
    routeOnly: "statusline",
    ...HIDDEN_ENGINE,
    all: ["statusline"],
  },
  {
    id: "adapter",
    group: "top",
    kind: "routing-only",
    classification: "routing-only",
    verbs: ["adapter"],
    routeOnly: "adapter",
    ...HIDDEN_ENGINE,
    all: ["adapter <harness> <target> [args]"],
  },
];
// ROUTES_TABLE_END

export type Action =
  | { type: "delegate"; tool: string; args: string[] }
  | { type: "hook"; name: string; path: string; projectDir?: string; hostResolved?: boolean }
  | {
    type: "hook-group";
    name: string;
    members: ReadonlyArray<HookGroupMember & { path: string }>;
    projectDir?: string;
    hostResolved?: boolean;
  }
  | { type: "statusline"; path: string; projectDir?: string }
  | { type: "adapter"; harness: AdapterHarness; target: string; extraArgs: string[]; path: string; projectDir?: string }
  | { type: "sensor-script-file"; id: string; args: string[]; projectDir?: string }
  | { type: "issue-report"; step: string; args: string[]; path: string }
  | { type: "version"; json: boolean; projectDir?: string }
  | { type: "stub"; message: string; code: number }
  | { type: "help"; scope: "human" | "engine" | "system" | "all" | "config" }
  | { type: "noun-help"; message: string }
  | { type: "error"; message: string; humanMessage?: string; code: number };

function text(fd: number, value: string | Uint8Array): void {
  if (typeof value === "string") {
    writeSync(fd, value);
    return;
  }
  writeSync(fd, value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Opt-in hook phase trace; aidlc-hook-trace.ts owns the switch and the format.
// It is loaded only when its variable is set, so a runtime tree without that
// file dispatches exactly as before.
function hookTrace(phase: string, detail?: Record<string, unknown>): void {
  if (!process.env.AIDLC_HOOK_TRACE_DIR) return;
  try {
    (require("./aidlc-hook-trace.ts") as typeof import("./aidlc-hook-trace.ts")).hookTrace(phase, detail);
  } catch {
    // Diagnostics only.
  }
}

// Hooks enter as `engine hook <name>`, or through a harness adapter as
// `engine adapter <harness> <target>`; only those routes are traced.
export function tracedHookRoute(argv: readonly string[]): "hook" | "adapter" | undefined {
  return argv[0] === "engine" && (argv[1] === "hook" || argv[1] === "adapter") && argv[2]
    ? argv[1]
    : undefined;
}

function dispatcherDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function toolsDir(): string {
  // Test seam for parity suites that need one dispatcher copy to delegate to a
  // different generated tools tree. Production resolves sibling tools beside
  // this dispatcher.
  const fromEnv = process.env.AIDLC_DISPATCH_TOOLS_DIR;
  if (fromEnv) return isAbsolute(fromEnv) ? fromEnv : resolve(process.cwd(), fromEnv);
  return dispatcherDir();
}

type AdapterHarness = "codex" | "copilot" | "cursor" | "kiro" | "kiro-ide";

const ADAPTER_HARNESS_LEAF: Record<AdapterHarness, string> = {
  codex: ".codex",
  copilot: ".aidlc",
  cursor: ".cursor",
  kiro: ".kiro",
  "kiro-ide": ".kiro",
};

function isAdapterHarness(value: string): value is AdapterHarness {
  return Object.hasOwn(ADAPTER_HARNESS_LEAF, value);
}

function adapterFile(harness: AdapterHarness): string {
  if (harness === "codex") return "aidlc-codex-adapter.ts";
  if (harness === "copilot") return "aidlc-copilot-adapter.ts";
  if (harness === "cursor") return "aidlc-cursor-adapter.ts";
  return "aidlc-kiro-adapter.ts";
}

// The KAS adapter reads its own payload, and only for the targets that need one,
// because Kiro IDE 0.12 left stdin open; every other adapter is handed stdin.
// `kiro-ide` names the KAS adapter. `kiro` names whichever Kiro tree carries the
// adapter file, so its layout decides.
function kasAdapter(action: Extract<Action, { type: "adapter" }>): boolean {
  if (action.harness === "kiro-ide") return true;
  return action.harness === "kiro" && kiroTreeLayout(dirname(dirname(action.path))) === "kas";
}

function packagedHookPath(file: string, runtimeLeaf: string, harness?: AdapterHarness): string {
  const harnessRoot = packagedHarnessRoot(runtimeLeaf, harness);
  return harnessRoot ? join(harnessRoot, "hooks", file) : "";
}

// The compiled engine runs only the hook and adapter files packaged beside its
// executable. A native project also holds copies of them, and those are project
// files: preferring them would let a changed project run in place of the
// installed runtime. A missing packaged file is a damaged install, so it fails
// at the caller instead of falling back to the project. The statusline only
// renders and is documented as customizable in the project, so it keeps the
// project-first order. The Bun dispatcher (the copy channel and source
// checkouts) keeps resolving beside itself and then in the project, because
// there the project holds the runtime.
export function resolveHookPath(
  file: string,
  harness?: AdapterHarness,
  projectDir = process.cwd(),
  compiled = isCompiledExecutable(),
): string {
  const moduleRelative = join(dispatcherDir(), "..", "hooks", file);
  const runtimeLeaf = harness
    ? ADAPTER_HARNESS_LEAF[harness]
    : runtimeHarnessDir(projectDir);
  const leaves = harness
    ? [ADAPTER_HARNESS_LEAF[harness]]
    : [
        runtimeLeaf,
        ...discoverProjectHarnesses(projectDir).map((candidate) => candidate.harnessDir),
        ".claude",
        ".kiro",
        ".codex",
        ".cursor",
      ].filter((value, index, values): value is string =>
        typeof value === "string" && value.length > 0 && values.indexOf(value) === index
      );
  const installed = leaves.map((leaf) => join(projectDir, leaf, "hooks", file));
  const executableRelative = packagedHookPath(file, runtimeLeaf, harness);
  if (compiled) {
    if (file !== "aidlc-statusline.ts") return executableRelative;
    return [...installed, executableRelative].find((candidate) => existsSync(candidate)) ??
      executableRelative;
  }
  const candidates = [moduleRelative, ...installed, executableRelative];
  return candidates.find((candidate) => existsSync(candidate)) ?? moduleRelative;
}

// A step of the issue report, by the split resolveHookPath makes: the compiled engine runs the skill's script
// packaged beside its executable, never the project's copy, so a changed copy in the project never runs in its
// place; a Bun dispatcher (the copy channel, a source checkout) runs its own tree's.
// resolveSkillsPath says where a tree keeps its skills. resolveHarnessRoot lets two runtime-root variables win,
// which a host's project settings can set, so a path outside the packaged tree is no script. "" is no script.
function issueReportScript(step: string, compiled = isCompiledExecutable()): string {
  const segments = ["aidlc-issue-report", "scripts", `${step}.ts`];
  if (!compiled) return resolveSkillsPath(segments);
  const harnessRoot = packagedHarnessRoot(runtimeHarnessDir());
  if (!harnessRoot) return "";
  const distributionRoot = dirname(harnessRoot);
  const path = resolveSkillsPath(segments, {
    projectDir: distributionRoot,
    harnessDir: basename(harnessRoot),
    distribution: basename(distributionRoot),
  });
  const inside = relative(distributionRoot, path);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? path : "";
}

function routeForms(route: Route): string[] {
  if (route.all) return [...route.all];
  return [...route.verbs];
}

export function listRoutes(): readonly Route[] {
  return ROUTES;
}

// `--no-color` is a launcher global every route honours, so no usage form in
// `all` spells it.
const ROUTE_ALWAYS_OPTIONS: readonly string[] = ["--no-color"];

export type RouteOption = {
  flag: string;
  /** The value placeholder `all` spells after the flag, without its angle brackets. */
  metavar?: string;
};

// One owner for "which options does this verb accept": the usage forms in
// `all`, plus the launcher globals the route's own metadata says it honours.
// `renderCommandHelp` and the shell-completion generator both read this, so
// command help and completions cannot drift apart or from the parser.
export function routeOptions(route: Route, verb: string): RouteOption[] {
  const metavars = new Map<string, string>();
  const flags = new Set<string>(ROUTE_ALWAYS_OPTIONS);
  if (route.outputModes.includes("json")) flags.add("--json");
  if (route.outputModes.includes("quiet")) flags.add("--quiet");
  if (route.networkPolicy !== "forbidden") flags.add("--offline");
  for (const line of usageFormsFor(route, verb)) {
    for (const match of line.matchAll(/(--[a-z][a-z-]*)(?:\s+<([^>]+)>)?/g)) {
      const flag = match[1];
      flags.add(flag);
      if (match[2] && !metavars.has(flag)) metavars.set(flag, match[2]);
    }
  }
  return [...flags].sort().map((flag) => {
    const metavar = metavars.get(flag);
    return metavar ? { flag, metavar } : { flag };
  });
}

function usageFormsFor(route: Route, verb: string): readonly string[] {
  return (route.all ?? []).filter((form) => form.split(/\s+/, 1)[0] === verb);
}

// The required placeholders a verb takes before its options, read from the
// same usage form, so `use <version>` documents its argument.
export function routePositionals(route: Route, verb: string): string[] {
  const form = usageFormsFor(route, verb)[0];
  if (!form) return [];
  const positionals: string[] = [];
  for (const token of form.split(/\s+/).slice(1)) {
    if (!token.startsWith("<")) break;
    positionals.push(token);
  }
  return positionals;
}

// The tool scripts behind a route that can change the machine (a release,
// machine-wide settings, the installation). Copy channels pre-approve
// AI-DLC's other tool scripts, never these, so running one directly shows the
// host's own prompt.
export function machineReachingTools(): string[] {
  return [...new Set(
    ROUTES.filter((route) => route.mutationScope === "machine" || route.mutationScope === "project-and-machine")
      .map((route) => route.tool)
      .filter((tool): tool is string => tool !== undefined),
  )].sort();
}

// AI-DLC's tool scripts a copy channel pre-approves: every one but those.
export function copyChannelToolScripts(): string[] {
  const machine = new Set(machineReachingTools());
  return [...new Set(Object.values(TOOLS))].filter((tool) => !machine.has(tool)).sort();
}

// The dispatcher's public commands, outside its engine namespace, that every
// install pre-approves, each spelled exactly as AI-DLC runs it: the doctor and
// version utilities in both spellings agents use (doctor with or without
// `--verbose`), status as `--status`, config's read-only forms (`--show`, with or without
// `--json`, top level or per section, and `--help`), and
// turning one recorded check back on
// (`config flags --clear-bypass <switch> --yes`, the form the skills name),
// which only ever raises a check. A host that matches text as written cannot
// tell a quoted or re-spelled machine-wide config flag from a project one, so
// every other config command, bare `config` (the guided setup) and turning a
// check off included, is left to the host's prompt.
export function copyChannelDispatcherCommands(): string[] {
  // Only the packager and the tests ask for this list, so the settings reader
  // loads here and the dispatcher's own start stays as light as before.
  const { RECORDABLE_PROJECT_BYPASSES } = require("./aidlc-settings.ts") as typeof import("./aidlc-settings.ts");
  return [
    "doctor",
    "doctor --verbose",
    "version",
    "--doctor",
    "--doctor --verbose",
    "--version",
    "--status",
    "config --help",
    // An unknown option there, answered with the config usage line and no
    // change; agents run it first for "show my settings".
    "config --show",
    "config --show --json",
    ...CONFIG_SECTIONS.flatMap((section) => [
      `config ${section} --show`,
      `config ${section} --show --json`,
      `config ${section} --help`,
    ]),
    ...RECORDABLE_PROJECT_BYPASSES.map((name) => `config flags --clear-bypass ${name} --yes`),
  ];
}

// The dispatcher's public commands, outside its engine namespace, that a Claude
// Code install also pre-approves bare and followed by any words, each as a step
// hands it to the agent: the team board, which `/aidlc team-board` runs as
// `team-board [--snapshot] [--space <name>] [--intent <name>]`. Each runs what
// its engine spelling (`engine orchestrate team-board`) runs, which the engine
// prefix already allows, so the person who asked for the board is not asked
// again. Only Claude Code's settings carry this list.
export function claudeDispatcherPrefixes(): string[] {
  return ["team-board"];
}

export function renderHumanHelp(): string {
  const invoke = aidlcInvocation();
  const out = process.stdout;
  const row = (name: string, summary: string): string =>
    `  ${cmd(name, out)}${" ".repeat(12 - name.length)}${summary}`;
  return [
    "aidlc - structured AI-driven development for your coding agent",
    "",
    heading("USAGE", out),
    `  ${cmd(`${invoke} <command> [flags]`, out)}`,
    "",
    heading("SET UP A PROJECT", out),
    row("config", "Set up, refresh, or pin this project (run bare for the guided setup)"),
    row("doctor", "Check this machine and project, with fixes for anything wrong"),
    "",
    heading("MANAGE THE MACHINE INSTALL", out),
    row("update", "Install and switch to a newer release"),
    row("use", "Switch to an exact installed release"),
    row("version", "Print binary and runtime versions"),
    row("uninstall", "Remove aidlc from this machine"),
    "",
    ...pluginCommandsHelp(out),
    heading("EXAMPLES", out),
    `  ${cmd(`${invoke} config`, out)}                     guided setup in the current project`,
    `  ${cmd(`${invoke} config models --show`, out)}       see which model each agent uses, and why`,
    `  ${cmd(`${invoke} doctor`, out)}                     find out why something isn't working`,
    "",
    heading("LEARN MORE", out),
    dim(`  Use '${invoke} <command> --help' for more about a command.`, out),
    dim("  Docs: https://awslabs.github.io/aidlc-workflows/", out),
    dim(`  Agents: workflows run through '${invoke} engine' - see '${invoke} engine --help'.`, out),
    "",
  ].join("\n");
}

// The commands this project's plugins add, under each plugin, when it has any.
// The plugins' stamps are looked for first, so a project without them, or no
// project, gets the same help as before without loading the engine library.
function pluginCommandsHelp(out: NodeJS.WriteStream): string[] {
  try {
    const dataDir = resolveHarnessPath(["tools", "data"]);
    if (!readdirSync(dataDir).some((file) => /^plugin-compose-[a-z][a-z0-9-]*\.json$/.test(file))) return [];
  } catch {
    return [];
  }
  const { pluginsEnabled, validScopes } = require("./aidlc-lib.ts") as typeof import("./aidlc-lib.ts");
  const { projectPluginCommands } = require("./aidlc-plugin-commands.ts") as typeof import("./aidlc-plugin-commands.ts");
  const rows = [...projectPluginCommands({ pluginsEnabled, validScopes }).commands.values()];
  if (rows.length === 0) return [];
  const width = Math.max(12, ...rows.map((row) => row.name.length + 2));
  const plugins = [...new Set(rows.map((row) => row.plugin))].sort();
  return [
    heading("PLUGIN COMMANDS", out),
    ...plugins.flatMap((plugin) => [
      `  ${plugin}`,
      ...rows.filter((row) => row.plugin === plugin)
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((row) => `    ${cmd(row.name, out)}${" ".repeat(width - row.name.length)}${row.description}`),
    ]),
    "",
  ];
}

// One-line meanings for every option the public commands accept, in the
// wording docs/guide/18-install-and-lifecycle.md uses, so command help and the
// guide say the same thing. A flag reachable from a public route without an
// entry here fails t230: the test is what stops a new flag shipping
// undocumented. These lines name no command, because the invocation differs
// per channel (`aidlc` natively, `bun <harness dir>/tools/aidlc.ts` on a copy)
// and a module constant cannot know which; a line that must name one belongs
// in renderCommandHelp, where `invoke` is resolved.
const FLAG_SUMMARIES: Readonly<Record<string, string>> = {
  "--allow-root": "Act as root where root is the only user (container, CI job, agent sandbox)",
  "--ca-bundle": "Trust this CA bundle when reaching the release host",
  "--channel": "Take this run's release from this channel; config --channel sets the one this machine follows",
  "--check": "Refresh release metadata without installing; exits 5 when a newer release is available, 0 when current",
  "--check-updates": "Refresh release metadata on a run that is otherwise cache-only (--json, --quiet, or no terminal)",
  "--dry-run": "Work out the whole plan and print it without changing any bytes",
  "--export": "Also write a redacted diagnostic bundle",
  "--from": "Use release files already on this machine instead of downloading",
  "--json": "Emit one result object",
  "--no-color": "Disable color output",
  "--offline": "Do no network work; say so rather than fetching",
  "--output": "Write the --export bundle here instead of its default place in the project",
  "--purge": "Also remove machine config, the update cache, pin registrations, the release channel, and the default harness",
  "--quiet": "Emit one summary or remediation line",
  "--release-api-url": "Read release metadata from this API instead of GitHub's",
  "--release-base-url": "Use this mirror for releases instead of GitHub",
  "--verbose": "Expand every check instead of collapsing the healthy ones",
  "--version": "Install this exact release instead of the newest one",
  "--yes": "Answer the questions a terminal would ask",
};

// A flag whose meaning really differs by command. `--yes` is the clearest
// case: uninstall needs it to remove anything without a terminal, while update
// and use ask only about replacing an `aidlc` in the bin directory that AI-DLC
// did not write. `--dry-run` is the other: on update the release is fetched
// and unpacked before the plan is printed, which matters on a metered link,
// and on config nothing is fetched at all.
const COMMAND_FLAG_SUMMARIES: Readonly<
  Partial<Record<PublicCommand, Readonly<Record<string, string>>>>
> = {
  update: {
    "--dry-run": "Get and check the release, then print the plan without installing anything",
    "--yes": "Answer yes to replacing an aidlc in the bin directory that AI-DLC did not write (Windows); nothing else asks",
  },
  use: {
    "--yes": "Answer yes to replacing an aidlc in the bin directory that AI-DLC did not write (Windows); nothing else asks",
  },
  uninstall: {
    "--yes": "Required when there is no terminal; at a terminal uninstall says what it removes, then proceeds without asking",
  },
};

function flagSummary(command: PublicCommand, flag: string): string {
  return COMMAND_FLAG_SUMMARIES[command]?.[flag] ?? FLAG_SUMMARIES[flag] ?? "";
}

// Options that only say where a release comes from, and options that only
// shape what a command prints, read better under their own headings than mixed
// into one list. "Release source" rather than "download" because doctor takes
// the same flags to read release information and never downloads a release.
const RELEASE_SOURCE_FLAGS: ReadonlySet<string> = new Set([
  "--ca-bundle",
  "--from",
  "--offline",
  "--release-api-url",
  "--release-base-url",
]);
const OUTPUT_FLAGS: ReadonlySet<string> = new Set([
  "--json",
  "--no-color",
  "--quiet",
]);

function optionForm(option: RouteOption): string {
  return option.metavar ? `${option.flag} <${option.metavar}>` : option.flag;
}

// Every group is rendered from one column width so the summaries line up
// across headings, and a group with no options is left out entirely.
function renderOptionGroups(
  summary: (flag: string) => string,
  options: readonly RouteOption[],
  out: typeof process.stdout,
): string[] {
  if (options.length === 0) return [];
  const width = Math.max(
    ...options.map((option) => optionForm(option).length),
  ) + 2;
  const groups: readonly { label: string; members: RouteOption[] }[] = [
    {
      label: "OPTIONS",
      members: options.filter((option) =>
        !RELEASE_SOURCE_FLAGS.has(option.flag) && !OUTPUT_FLAGS.has(option.flag)
      ),
    },
    {
      label: "RELEASE SOURCE",
      members: options.filter((option) => RELEASE_SOURCE_FLAGS.has(option.flag)),
    },
    { label: "OUTPUT", members: options.filter((option) => OUTPUT_FLAGS.has(option.flag)) },
  ];
  const lines: string[] = [];
  for (const group of groups) {
    if (group.members.length === 0) continue;
    lines.push("", heading(group.label, out));
    for (const option of group.members) {
      const form = optionForm(option);
      lines.push(`  ${form}${" ".repeat(Math.max(2, width - form.length))}${summary(option.flag)}`);
    }
  }
  return lines;
}

const COMMAND_HELP_USAGE: Record<PublicCommand, string> = {
  config: "aidlc config [options]",
  doctor: "aidlc doctor [options]",
  version: "aidlc version [--json]",
  update: "aidlc update [options]",
  use: "aidlc use <version> [options]",
  uninstall: "aidlc uninstall [options]",
};

const ROOT_CONFIG_HELP_VALUE_FLAGS = new Set([
  "--ca-bundle",
  "--channel",
  "--from",
  "--harness",
  "--mcp",
  "--pin",
  "--plan-token",
  "--project-dir",
  "--release-base-url",
]);

function publicCommandFromToken(token: string | undefined): PublicCommand | null {
  if ((PUBLIC_COMMANDS as readonly (string | undefined)[]).includes(token)) {
    return token as PublicCommand;
  }
  if (token === "--doctor") return "doctor";
  if (token === "--version") return "version";
  return null;
}

export function renderCommandHelp(command: PublicCommand): string {
  const route = ROUTES.find((candidate) =>
    candidate.namespace === "public" &&
    candidate.group === "top" &&
    candidate.verbs.includes(command)
  );
  if (!route) throw new Error(`dispatcher route registry is missing public command ${command}`);
  const invoke = aidlcInvocation();
  const out = process.stdout;
  if (command === "config") {
    const sectionRow = (name: string, summary: string): string =>
      `  ${cmd(name, out)}${" ".repeat(12 - name.length)}${summary}`;
    // Both Kiro trees' host is Kiro; these are the words the setup picker
    // shows for them (t230 pins every row to the picker's words).
    const harnessWords: Readonly<Record<string, string>> = {
      kiro: "Kiro CLI (V2)",
      "kiro-ide": "Kiro (Kiro IDE and Kiro CLI on its v3 engine)",
    };
    const harnesses = typedHarnessHosts();
    const nameWidth = Math.max(...harnesses.map(({ name }) => name.length)) + 2;
    return [
      "Set up, refresh, or change AI-DLC project configuration",
      "",
      heading("USAGE", out),
      `  ${cmd(`${invoke} config`, out)}`,
      `  ${cmd(`${invoke} config <section> [flags]`, out)}`,
      "",
      heading("SECTIONS", out),
      sectionRow("models", "Which model and effort each agent uses, or the Kiro CLI session model (presets: thorough, balanced, minimal)"),
      sectionRow("runtime", "Whether hooks can find bun, aidlc, and the selected harness"),
      sectionRow("providers", "Provider, AWS region/profile, and manual provider actions"),
      sectionRow("trust", "Host trust and command allowlist acknowledgement"),
      sectionRow("flags", "Default scope, swarm, hook debug, sensor timeout, and bypasses"),
      sectionRow("project", "Plugins, MCP servers, and shell completions"),
      "",
      heading("THE PIECE OF WORK YOU ARE ON", out),
      `  ${cmd(`${invoke} config set <key> <value>`, out)}   Change one of its settings (depth, review, guard-policy, guard.<fence>, sensors, ...)`,
      `  ${cmd(`${invoke} config get <key>`, out)}           Print one setting`,
      `  ${cmd(`${invoke} config list`, out)}                List them all`,
      "",
      heading("COMMON FLAGS", out),
      "  --harness <name>  The tool to set up, refresh or add in this project (names under HARNESSES); kiro and kiro-v2 switch a Kiro project in place",
      "  --pin <version>   Pin this project to an installed release",
      "  --download        Fetch and verify the release this project needs, if it is missing",
      `  --channel [name]  Show or set the release channel this machine follows (stable, preview); ${invoke} update --channel switches for one run only`,
      "  --show            Show one section, or every section with no section named, without changing it",
      "  --dry-run         Print the transaction plan without writing",
      "  --yes             Confirm explicit choices; it never chooses values",
      "",
      heading("HARNESSES", out),
      ...harnesses.map(({ id, name, host }) => `  ${name.padEnd(nameWidth)}${harnessWords[id] ?? host}`),
      "",
      heading("EXAMPLES", out),
      `  ${cmd(`${invoke} config`, out)}`,
      `  ${cmd(`${invoke} config --show`, out)}`,
      `  ${cmd(`${invoke} config models --show`, out)}`,
      `  ${cmd(`${invoke} config models --preset thorough --project --yes`, out)}`,
      "",
      dim("Every interactive question has an equivalent flag for non-interactive use.", out),
      dim(`Full flag reference: ${invoke} config <section> --help`, out),
      "",
    ].join("\n");
  }
  const descriptions: Record<Exclude<PublicCommand, "config">, string> = {
    doctor: "Check this machine and project and show a fix for every problem",
    version: "Print binary and selected runtime versions, and the release a pinned project runs on",
    update: "Install and switch to a newer aidlc release",
    use: "Switch this machine to an exact aidlc release",
    uninstall: "Remove aidlc from this machine",
  };
  const examples: Partial<Record<Exclude<PublicCommand, "config">, string[]>> = {
    doctor: [`  ${invoke} doctor`, `  ${invoke} doctor --verbose`],
    update: [
      `  ${invoke} update --check`,
      `  ${invoke} update --dry-run`,
      `  ${invoke} update --channel preview`,
    ],
    use: [`  ${invoke} use 2.6.2`],
    uninstall: [`  ${invoke} uninstall`, `  ${invoke} uninstall --purge`, `  ${invoke} uninstall --allow-root`],
  };
  const argumentSummaries: Readonly<Record<string, string>> = {
    "<version>": "The exact release to switch to, for example 2.10.0; downloaded first if this machine does not have it",
  };
  const positionals = routePositionals(route, command);
  const options = routeOptions(route, command);
  return [
    descriptions[command],
    "",
    heading("USAGE", out),
    `  ${cmd(`${invoke} ${COMMAND_HELP_USAGE[command].replace(/^aidlc\s+/, "")}`, out)}`,
    ...(positionals.length
      ? [
          "",
          heading("ARGUMENTS", out),
          ...positionals.map((placeholder) =>
            `  ${placeholder}${" ".repeat(2)}${argumentSummaries[placeholder] ?? ""}`
          ),
        ]
      : []),
    ...renderOptionGroups((flag) => flagSummary(command, flag), options, out),
    ...(examples[command]?.length
      ? [
          "",
          heading("EXAMPLES", out),
          ...(examples[command] ?? []).map((line) =>
            `  ${cmd(line.trimStart(), out)}`
          ),
        ]
      : []),
    "",
    dim(`Run '${invoke} --help' for the public command list.`, out),
    "",
  ].join("\n");
}

// `aidlc plugin test`: the route's usage form for the verb is its one list of
// options. Its help renders from that form here, and its handler in
// aidlc-utility.ts takes exactly the options routeOptions reads from it.
const PLUGIN_TEST_FLAG_SUMMARIES: Readonly<Record<string, string>> = {
  "--harness": "The harness to test, when the project has more than one",
  "--install": "A project set up with AI-DLC; the test composes into a copy of it and never changes it",
  "--with": "Your checkout of the base plugin this one builds on, composed into the copy first",
};

export function pluginAuthorCommand(verb: "validate" | "build" | "test"): { usage: string; options: RouteOption[] } {
  const route = ROUTES.find((candidate) => candidate.id === "plugin-author");
  const form = route ? usageFormsFor(route, verb)[0] : undefined;
  if (!route || !form) throw new Error(`dispatcher route registry is missing plugin ${verb}`);
  return { usage: `${aidlcInvocation()} plugin ${form}`, options: routeOptions(route, verb) };
}

export function renderPluginTestHelp(): string {
  const { usage, options } = pluginAuthorCommand("test");
  const out = process.stdout;
  return [
    "Check that a plugin composes cleanly into a copy of a project, which is never changed",
    "",
    heading("USAGE", out),
    `  ${cmd(usage, out)}`,
    "",
    heading("ARGUMENTS", out),
    "  [path]  The plugin's folder, the one holding .aidlc-plugin/plugin.json; the current folder when left out",
    ...renderOptionGroups(
      (flag) => PLUGIN_TEST_FLAG_SUMMARIES[flag] ?? FLAG_SUMMARIES[flag] ?? "",
      options,
      out,
    ),
    "",
  ].join("\n");
}

function commandHelpRequest(argv: readonly string[]): PublicCommand | null {
  const clean = withoutProjectDirFlag(argv);
  const invocation = clean[0];
  const command = publicCommandFromToken(invocation);
  const delimiter = clean.indexOf("--");
  const commandArgs = delimiter < 0 ? clean : clean.slice(0, delimiter);
  if (
    !command ||
    !commandArgs.slice(1).some((token) => token === "--help" || token === "-h")
  ) {
    return null;
  }
  if (command === "config") {
    const normalized = normalizePublicCommandArgv(argv, command, invocation);
    for (let index = 1; index < normalized.length; index++) {
      const token = normalized[index];
      if (ROOT_CONFIG_HELP_VALUE_FLAGS.has(token)) {
        const value = normalized[index + 1];
        if (value && !value.startsWith("-")) index++;
        continue;
      }
      if (token === "--help" || token === "-h") return command;
      if (!token.startsWith("-")) return null;
    }
    return null;
  }
  return command;
}

function stripHelpGroupPrefix(group: string, form: string): string {
  if (form === group) return "";
  return form.startsWith(`${group} `) ? form.slice(group.length + 1) : form;
}

export function renderNamespaceHelp(
  options: NamespaceHelpOptions,
  summaryOverrides: ReadonlyMap<string, string> = new Map(),
): string {
  const lines: string[] = [`${aidlcInvocation()} ${options.usage}`, "", options.header];
  const grouped = new Map<string, string[]>();
  const summaries = new Map<string, string>();
  const sections = new Map<string, readonly HelpSection[]>();
  for (const route of ROUTES) {
    if (
      route.namespace !== options.namespace ||
      options.excludedRouteIds?.has(route.id)
    ) {
      continue;
    }
    const group = route.group === "top"
      ? route.id.replace(/^top-/, "")
      : route.group;
    grouped.set(group, [...(grouped.get(group) ?? []), ...routeForms(route)]);
    const summary = summaryOverrides.get(group) ?? route.helpSummary;
    if (summary) summaries.set(group, summary);
    if (route.helpSections) sections.set(group, route.helpSections);
  }
  for (const [group, forms] of grouped) {
    const summary = summaries.get(group);
    if (summary) {
      lines.push(`  ${group}: ${summary}`);
      continue;
    }
    const helpSections = sections.get(group);
    if (helpSections) {
      lines.push(`  ${group}:`);
      for (const section of helpSections) {
        lines.push(`    ${section.label}: ${section.forms.join(", ")}`);
      }
      continue;
    }
    const rendered = forms.map((form) => stripHelpGroupPrefix(group, form));
    if (rendered.length === 1 && rendered[0] === "") {
      lines.push(`  ${group}`);
      continue;
    }
    lines.push(`  ${group}: ${rendered.filter(Boolean).join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

export async function renderEngineHelp(): Promise<string> {
  const { sensorHelpSummaries } = await import("./aidlc-sensor.ts");
  return renderNamespaceHelp(ENGINE_NAMESPACE_HELP, sensorHelpSummaries());
}

function renderConfigHelp(): string {
  const route = ROUTES.find((candidate) => candidate.id === "config");
  if (!route) throw new Error("dispatcher route registry is missing engine noun config");
  return [
    `${aidlcInvocation()} engine config <verb> [args] [--intent <id>] [--space <name>]`,
    "",
    "Settings for the selected piece of work:",
    ...routeForms(route).map((form) => `  ${form}`),
    "",
  ].join("\n");
}

export function renderAllHelp(): string {
  return [
    renderHumanHelp().trimEnd(),
    "",
    "Hidden namespaces:",
    `  engine  Generated harness surfaces only; not for human scripts. Run: ${aidlcInvocation()} engine --help`,
    `  system  This user's installation; unsupported interface. Run: ${aidlcInvocation()} system --help`,
    "",
  ].join("\n");
}

function topLevelError(command: string): Action {
  return {
    type: "error",
    code: 2,
    message: `aidlc: unknown command or noun '${command}'; try '${aidlcInvocation()} --help'\n`,
  };
}

function editDistance(left: string, right: string): number {
  const row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const prior = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        diagonal + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      diagonal = prior;
    }
  }
  return row[right.length];
}

function publicCommandError(command: string): Action {
  const invoke = aidlcInvocation();
  const nearest = [...PUBLIC_COMMANDS]
    .map((candidate) => ({ candidate, distance: editDistance(command, candidate) }))
    .sort((left, right) =>
      left.distance - right.distance || left.candidate.localeCompare(right.candidate)
    )[0];
  const tip = nearest && nearest.distance <= 2
    ? `\n  tip: did you mean '${nearest.candidate}'?\n`
    : "";
  return {
    type: "error",
    code: 2,
    message: `aidlc: unknown command or noun '${command}'; try '${aidlcInvocation()} --help'\n`,
    humanMessage:
      `${errorLabel("error:", process.stderr)} unknown command '${command}'\n${
        tip ? `\n  ${tipLabel("tip:", process.stderr)} did you mean '${nearest?.candidate}'?\n` : ""
      }\n` +
      `${heading("usage:", process.stderr)} ${invoke} <command> [flags]\n` +
      `For the full list, run '${invoke} --help'.\n`,
  };
}

function nounError(noun: string, verb: string | undefined, namespace: "engine" | "system" = "engine"): Action {
  const detail = verb ? `unknown verb '${verb}'` : "missing verb";
  return {
    type: "error",
    code: 2,
    message: `aidlc: ${detail} for ${namespace} noun '${noun}'; try '${aidlcInvocation()} ${namespace} --help'\n`,
  };
}

// `engine <noun> --help` (#2449): the noun's verbs, from the routes that own
// them. A verb's tool owns its flags, so the way to them is named only where
// every route of the noun says its tool answers `<verb> --help`.
function nounHelp(noun: string, routes: readonly Route[], namespace: "engine" | "system"): Action {
  const invoke = `${aidlcInvocation()} ${namespace} ${noun}`;
  const verbHelp = routes.every((route) => route.verbHelp === true);
  return {
    type: "noun-help",
    message: `usage: ${invoke} <verb> [flags]\nverbs: ${routes.flatMap((route) => route.verbs).join(", ")}\n` +
      (verbHelp ? `For a verb's flags, run '${invoke} <verb> --help'.\n` : ""),
  };
}

function requireValue(noun: string, verb: string, value: string | undefined): Action | undefined {
  if (value) return undefined;
  return nounError(noun, verb);
}

function isSafeName(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]*$/i.test(value);
}

// TRANSLATION_LOGIC_START
function handleWorkspace(argv: string[]): Action {
  const command = parseDispatcherWorkspaceCommand(argv);
  if (command.kind === "not-workspace") return nounError(argv[0], argv[1]);
  if (command.kind === "error") {
    return { type: "error", code: 2, message: `${command.message}\n` };
  }
  const utilityArgv = dispatcherWorkspaceUtilityArgv(command);
  if (utilityArgv === null) return nounError(argv[0], argv[1]);
  return { type: "delegate", tool: TOOLS.utility, args: utilityArgv };
}

function handleConfig(route: Route, argv: string[]): Action {
  const verb = argv[1];
  if (verb === "get" || verb === "list" || verb === "kept") {
    const target = route.targets?.[verb];
    if (target) return { type: "delegate", tool: TOOLS.utility, args: [target, ...argv.slice(2)] };
  }
  if (verb === "--help" || verb === "-h" || verb === "help") return { type: "help", scope: "config" };
  if (verb !== "set") return nounError("config", verb);

  const key = argv[2];
  const value = argv[3];
  if (key === "guard.human-presence") {
    return { type: "error", code: 2, message: `aidlc: ${HUMAN_PRESENCE_NO_SWITCH}\n` };
  }
  const target = route.targets?.[`set ${key}`];
  if (target) {
    const missing = requireValue("config", `set ${key}`, value);
    if (missing) return missing;
    return { type: "delegate", tool: TOOLS.utility, args: [target, `--${key}`, value, ...argv.slice(4)] };
  }
  return nounError("config", key ? `set ${key}` : "set");
}

// `plugin help`: the plugin noun's commands, as the route lists them.
function pluginHelp(): string {
  const rows = ROUTES.find((route) => route.custom === "plugin")?.human ?? [];
  const width = Math.max(...rows.map((row) => row.command.length));
  return rows.map((row) => `  ${row.command.padEnd(width)}  ${row.summary}\n`).join("");
}

function handlePlugin(argv: string[]): Action {
  const command = parseDispatcherPluginCommand(argv);
  if (command.kind === "help") {
    return { type: "noun-help", message: pluginHelp() };
  }
  if (command.kind === "error") {
    return { type: "error", code: 1, message: `${command.message}\n` };
  }
  if (command.kind === "run") {
    if (argv[1] === "list" || argv[1] === "sync") {
      return { type: "delegate", tool: TOOLS.plugin, args: [argv[1], ...argv.slice(2)] };
    }
    return { type: "delegate", tool: TOOLS.utility, args: command.argv };
  }
  return nounError("plugin", argv[1]);
}

function handleGen(argv: string[]): Action {
  const verb = argv[1];
  if (verb === "runners") {
    // Keep --check as a flag-shaped route. Other runner flags are passed
    // through unchanged, including Windows callers that avoid shell redirects.
    if (argv[2] === "--check") {
      return { type: "delegate", tool: TOOLS.runnerGen, args: ["check", ...argv.slice(3)] };
    }
    return { type: "delegate", tool: TOOLS.runnerGen, args: ["write", ...argv.slice(2)] };
  }
  if (verb === "runner-list") {
    return { type: "delegate", tool: TOOLS.runnerGen, args: ["list", ...argv.slice(2)] };
  }
  if (verb === "runner-scopes") {
    return { type: "delegate", tool: TOOLS.runnerGen, args: ["scopes", ...argv.slice(2)] };
  }
  if (verb === "stage-table" || verb === "scope-table") {
    return { type: "delegate", tool: TOOLS.utility, args: [verb, ...argv.slice(2)] };
  }
  return nounError("gen", verb);
}

function handleCustom(route: Route, argv: string[]): Action {
  if (route.custom === "workspace") return handleWorkspace(argv);
  if (route.custom === "config") return handleConfig(route, argv);
  if (route.custom === "plugin") return handlePlugin(argv);
  if (route.custom === "gen") return handleGen(argv);
  return nounError(argv[0], argv[1]);
}

function handleRouteOnly(route: Route, argv: string[]): Action {
  if (route.routeOnly === "issue-report") {
    const [noun, step, ...args] = argv;
    // A step's own `--help` would start a whole collection: collect reads no such flag.
    if ([step, args[0]].some((word) => word === "--help" || word === "-h")) return nounHelp(noun, [route], "engine");
    if (!step || !route.verbs.includes(step)) return nounError(noun, step);
    return { type: "issue-report", step, args, path: issueReportScript(step) };
  }
  if (route.routeOnly === "tool-passthrough") {
    if (!route.tool) return nounError(argv[0], argv[1]);
    return { type: "delegate", tool: route.tool, args: argv.slice(1) };
  }
  if (route.routeOnly === "hook") {
    const name = argv[1];
    if (!name) return nounError("hook", undefined);
    if (!isSafeName(name)) return nounError("hook", name);
    // 2.8.0 projected the Cursor and Copilot adapters onto this one-argument
    // route (`aidlc engine hook cursor-adapter <target>`), and that wiring is
    // project-owned, so `aidlc update` alone cannot rewrite it. Resolve those
    // two shipped spellings to the adapter action they meant.
    if (name === "cursor-adapter" || name === "copilot-adapter") {
      const harness: AdapterHarness = name === "cursor-adapter" ? "cursor" : "copilot";
      const target = argv[2];
      if (!target) return nounError("adapter", undefined);
      if (!isSafeName(target)) return nounError("adapter", target);
      return {
        type: "adapter",
        harness,
        target,
        extraArgs: argv.slice(3),
        path: resolveHookPath(adapterFile(harness), harness),
      };
    }
    // One registration, several hooks: the checks a host would start as its own
    // process each run here, in this process (aidlc-command.ts HOOK_GROUPS).
    const members = hookGroupMembers(name);
    if (members !== null) {
      return {
        type: "hook-group",
        name,
        members: members.map((member) => ({
          ...member,
          path: resolveHookPath(`aidlc-${member.hook}.ts`),
        })),
      };
    }
    return { type: "hook", name, path: resolveHookPath(`aidlc-${name}.ts`) };
  }
  if (route.routeOnly === "statusline") {
    return { type: "statusline", path: resolveHookPath("aidlc-statusline.ts") };
  }
  if (route.routeOnly === "adapter") {
    const harness = argv[1];
    const target = argv[2];
    if (!harness) return nounError("adapter", undefined);
    if (!isAdapterHarness(harness)) return nounError("adapter", harness);
    if (!target) return nounError("adapter", undefined);
    if (!isSafeName(target)) return nounError("adapter", target);
    const file = adapterFile(harness);
    return {
      type: "adapter",
      harness,
      target,
      extraArgs: argv.slice(3),
      path: resolveHookPath(file, harness),
    };
  }
  return nounError(argv[0], argv[1]);
}

function resolveAlias(argv: string[], engineNamespace = false): Action | undefined {
  const head = argv[0];
  if (engineNamespace && head === "__sensor-script-file") {
    const id = argv[1];
    if (!id || !isSafeName(id)) {
      return topLevelError(argv.slice(0, 2).join(" "));
    }
    return {
      type: "sensor-script-file",
      id,
      args: argv.slice(2),
    };
  }
  if (engineNamespace && head === "__sensor-script") {
    const scripts: Record<string, string> = {
      "claim-sources": TOOLS.sensorClaimSources,
      linter: TOOLS.sensorLinter,
      "required-sections": TOOLS.sensorRequiredSections,
      traceability: TOOLS.sensorTraceability,
      "type-check": TOOLS.sensorTypeCheck,
      "upstream-coverage": TOOLS.sensorUpstreamCoverage,
    };
    const tool = scripts[argv[1] ?? ""];
    return tool
      ? { type: "delegate", tool, args: argv.slice(2) }
      : topLevelError(argv.slice(0, 2).join(" "));
  }
  if (head === "--status") return { type: "delegate", tool: TOOLS.utility, args: ["status", ...argv.slice(1)] };
  if (head === "--claim") return { type: "delegate", tool: TOOLS.utility, args: ["claim", ...argv.slice(1)] };
  if (head === "--release") return { type: "delegate", tool: TOOLS.utility, args: ["release", ...argv.slice(1)] };
  if (head === "--doctor") return { type: "delegate", tool: TOOLS.doctor, args: ["doctor", ...argv.slice(1)] };
  if (head === "--version") return { type: "version", json: false };
  if (head === "--resume") return { type: "delegate", tool: TOOLS.orchestrate, args: ["next", "--resume", ...argv.slice(1)] };
  if (head === "--scope") return { type: "delegate", tool: TOOLS.orchestrate, args: ["next", "--scope", ...argv.slice(1)] };
  return undefined;
}

function resolveTop(argv: string[]): Action | undefined {
  const verb = argv[0];
  for (const route of ROUTES.filter((item) =>
    item.group === "top" && item.namespace === "public"
  )) {
    if (!route.verbs.includes(verb)) continue;

    if (route.kind === "top-passthrough" && route.tool) {
      if (verb === "version") return { type: "version", json: false };
      return { type: "delegate", tool: route.tool, args: [verb, ...argv.slice(1)] };
    }
    if (route.kind === "top-prefix" && route.tool && route.prefix) {
      return { type: "delegate", tool: route.tool, args: [...route.prefix, ...argv.slice(1)] };
    }
    if (route.kind === "top-stub") {
      return {
        type: "stub",
        code: 3,
        message: "reserved; not available in this install\n",
      };
    }
    if (route.kind === "top-help") return { type: "help", scope: "human" };
    if (route.kind === "routing-only") return handleRouteOnly(route, argv);
  }
  return undefined;
}

function resolveNoun(argv: string[], namespace: Exclude<RouteNamespace, "public">): Action | undefined {
  const noun = argv[0];
  const routes = ROUTES.filter((item) =>
    item.namespace === namespace && item.group === noun
  );
  if (routes.length === 0) return undefined;

  for (const route of routes) {
    if (route.kind === "routing-only") return handleRouteOnly(route, argv);

    const verb = argv[1];
    if (!verb || !route.verbs.includes(verb)) continue;

    if (route.kind === "top-stub") {
      return {
        type: "stub",
        code: 3,
        message: `${noun} ${verb} is reserved for the next lifecycle release\n`,
      };
    }
    if (route.kind === "noun-passthrough" && route.tool) {
      return {
        type: "delegate",
        tool: route.tool,
        args: [...(route.prefix ?? []), verb, ...argv.slice(2)],
      };
    }
    if (route.kind === "noun-map" && route.tool && route.targets) {
      return { type: "delegate", tool: route.tool, args: [route.targets[verb], ...argv.slice(2)] };
    }
  }

  const custom = routes.find((route) => route.kind === "custom");
  if (custom) return handleCustom(custom, argv);
  if (argv[1] === "--help" || argv[1] === "-h") return nounHelp(noun, routes, namespace);
  return nounError(noun, argv[1], namespace);
}

function resolveEngine(argv: string[]): Action {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    return { type: "help", scope: "engine" };
  }

  const alias = resolveAlias(argv, true);
  if (alias) return alias;

  const noun = resolveNoun(argv, "engine");
  if (noun) return noun;

  const top = ROUTES.find((route) =>
    route.namespace === "engine" &&
    route.group === "top" &&
    route.verbs.includes(argv[0])
  );
  if (top?.kind === "top-passthrough" && top.tool) {
    return { type: "delegate", tool: top.tool, args: [argv[0], ...argv.slice(1)] };
  }

  const routeOnly = ROUTES.find((route) =>
    route.namespace === "engine" &&
    route.group === "top" &&
    route.kind === "routing-only" &&
    route.verbs.includes(argv[0])
  );
  if (routeOnly) return handleRouteOnly(routeOnly, argv);

  return engineNounError(argv[0]);
}

// An engine noun the route table does not hold: the nearest one by spelling
// (`sensors` is `sensor`, which an agent guessed live), and the engine's own
// help, never the public one, which lists no engine noun.
function engineNounError(noun: string): Action {
  const invoke = aidlcInvocation();
  const nouns = new Set(ROUTES.filter((route) => route.namespace === "engine")
    .flatMap((route) => route.group === "top" ? route.verbs : [route.group]));
  const nearest = [...nouns]
    .map((candidate) => ({ candidate, distance: editDistance(noun, candidate) }))
    .sort((left, right) => left.distance - right.distance || left.candidate.localeCompare(right.candidate))[0];
  const tip = nearest && nearest.distance <= 2 ? ` did you mean '${invoke} engine ${nearest.candidate}'?` : "";
  return {
    type: "error",
    code: 2,
    message: `aidlc: unknown command or noun 'engine ${noun}';${tip} try '${invoke} engine --help'\n`,
  };
}

function resolveSystem(argv: string[]): Action {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    return { type: "help", scope: "system" };
  }

  const noun = resolveNoun(argv, "system");
  if (noun) return noun;

  const top = ROUTES.find((route) =>
    route.namespace === "system" &&
    route.group === "top" &&
    route.verbs.includes(argv[0])
  );
  if (top?.kind === "top-passthrough" && top.tool) {
    return { type: "delegate", tool: top.tool, args: [argv[0], ...argv.slice(1)] };
  }
  return topLevelError(`system ${argv[0]}`);
}

// Public noun routes (the v2 team/authoring surface): `aidlc unit <verb>` and
// `aidlc plugin <validate|build|test>` resolve at the top level without the engine
// prefix. A head token whose verb does not match falls through to the public
// unknown-command error rather than a noun error, so `aidlc plugin list`
// remains "unknown command 'plugin'" (that engine surface is `aidlc engine
// plugin list`).
function resolvePublicNoun(argv: string[]): Action | undefined {
  const noun = argv[0];
  const verb = argv[1];
  for (const route of ROUTES.filter((item) =>
    item.namespace === "public" && item.group !== "top" && item.group === noun
  )) {
    if (!verb || !route.verbs.includes(verb)) continue;
    if (route.kind === "noun-passthrough" && route.tool) {
      return {
        type: "delegate",
        tool: route.tool,
        args: [...(route.prefix ?? []), verb, ...argv.slice(2)],
      };
    }
    if (route.kind === "noun-map" && route.tool && route.targets) {
      return { type: "delegate", tool: route.tool, args: [route.targets[verb], ...argv.slice(2)] };
    }
  }
  return undefined;
}

function resolveActionWithoutGlobalFlags(argv: string[]): Action {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    return { type: "help", scope: "human" };
  }
  if (argv[0] === "help") {
    return {
      type: "help",
      scope: argv[1] === "--all" ? "all" : "human",
    };
  }
  if (argv[0] === "engine") return resolveEngine(argv.slice(1));
  if (argv[0] === "system") return resolveSystem(argv.slice(1));

  const alias = resolveAlias(argv);
  if (alias) return alias;

  // The settings of the piece of work, typed at a terminal without `engine`
  // (`config set guard.review-freeze off`, `config get depth`, `config list`):
  // the same verbs the skills run. They used to fail as an unknown section.
  if (argv[0] === "config" && ["set", "get", "list"].includes(argv[1] ?? "")) {
    return resolveEngine(argv);
  }

  const top = resolveTop(argv);
  if (top) return top;

  const publicNoun = resolvePublicNoun(argv);
  if (publicNoun) return publicNoun;

  return publicCommandError(argv[0]);
}

// The 2.8.0 Copilot adapter spawned its core hooks as `aidlc hook <name>` (no
// `engine` namespace). That adapter still lives in every native Copilot project
// configured by 2.8.0. The compiled engine runs its packaged adapter
// instead (resolveHookPath()), but a Bun dispatcher still resolves the project
// copy, so the spelling stays accepted ONLY in the context that adapter's
// children run in: runAdapter()
// pins AIDLC_HARNESS_NAME=copilot and, under the compiled binary, exports
// AIDLC_COMPILED_EXECUTABLE, and the adapter forwards both. Any other caller
// keeps getting `unknown command 'hook'`; `aidlc config` installs the adapter
// that uses the canonical `engine hook` route.
function canonicalizeLegacyCopilotHookArgv(argv: string[]): string[] {
  return argv[0] === "hook" &&
      process.env.AIDLC_HARNESS_NAME === "copilot" &&
      (process.env.AIDLC_COMPILED_EXECUTABLE ?? "") !== ""
    ? ["engine", ...argv]
    : argv;
}

/**
 * Where the person's own words begin on this line, as an index into `argv`: the
 * first word after the route the resolver named and the subcommand's own verb.
 * Everything from there on is the subcommand's argv, which is where a request of
 * theirs lives, so a token that looks like one of this launcher's flags among
 * those words is one of their words and stays exactly where they typed it.
 *
 * `route` is how many leading tokens the resolver read as the route (the
 * delegate's own argv is what is left), so the grammar decides the boundary and
 * nothing here mirrors it. `verbOnLine` is false for a shortcut that opens the
 * line with one of `next`'s own flags (`aidlc --resume`), which stands for the
 * route and the verb. A flag's value is never a word of theirs, and a flag
 * `next` takes with no value takes no word: the rule nextArgsCarryRequestWords
 * reads in aidlc-lib.ts (nextFlagTakesFollowing).
 */
function theirWordsBegin(argv: readonly string[], route: number, verbOnLine = true): number | undefined {
  let named = 0;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") return i;
    if (token.startsWith("-")) {
      if (nextFlagTakesFollowing(token, argv[i + 1])) i++;
      continue;
    }
    // A leading `compose` after the verb is the engine's own, as the
    // orchestrator's launcher reads it (requestWordsBeginAt).
    if (named === route + 1 && token === "compose") continue;
    named++;
    if (named > route + (verbOnLine ? 1 : 0)) return i;
  }
  return undefined;
}

// Whether the dispatcher words after `engine` route to a command in `admitted`
// (the state-transition guard's delegateAdmittedVerbs): Kiro IDE builds each
// persona's shell deny from it, and the Cursor adapter lets a delegate run that
// command. It lives here, not in the guard, so the guard loads without the
// dispatcher, as a guard that cannot load refuses nothing.
export function admittedEngineRoute(
  admitted: Readonly<Record<string, readonly string[]>>,
  words: readonly string[],
): boolean {
  const action = resolveAction([TRUSTED_ROUTE_NAMESPACE, ...words]);
  return action.type === "delegate" && (admitted[action.tool] ?? []).includes(action.args[0] ?? "");
}

export function resolveAction(
  rawArgv: string[],
  compiled = isCompiledExecutable(),
): Action {
  const first = resolveActionFrom(rawArgv, compiled, Number.POSITIVE_INFINITY);
  const words = first.words;
  // What is wrong with one of our own options is the person's to act on only
  // where our options are read. Among their own words that token is their word,
  // and the line still carries the request they typed.
  if (first.grammar !== undefined && (words === undefined || first.grammar.at < words)) {
    return { type: "error", code: 2, message: first.grammar.message };
  }
  // Their words begin after the route and the verb. When one of our own flags
  // sat among them, read the line again and leave that one alone.
  if (words === undefined) return first.action;
  if (first.ourFlagsFrom === undefined || first.ourFlagsFrom < words) {
    return first.action;
  }
  return resolveActionFrom(rawArgv, compiled, words).action;
}

/**
 * Where our own options stop being ours on this line: the index their words
 * begin at, or infinity when the line carries none. The same boundary
 * resolveAction reads, so one answer serves both.
 */
function ourFlagLimit(
  rawArgv: string[],
  compiled = isCompiledExecutable(),
): number {
  return resolveActionFrom(rawArgv, compiled, Number.POSITIVE_INFINITY).words ??
    Number.POSITIVE_INFINITY;
}

/**
 * A request of the person's own rides on one route: `next`, the orchestrator's,
 * where everything after its verb is a word of theirs. The rest of the grammar
 * is this engine's own words in a fixed shape (`intent switch <name>`), and
 * those commands refuse an extra word rather than hand it on, so our options
 * stay ours there wherever they sit.
 *
 * A `next` line that is one of the workspace commands, whole, is one of those
 * too, by the rule the whole engine reads it with: a leading `intent` or
 * `space` with that command's own shape after it is its argv, while the same
 * word opening a sentence is theirs (aidlc-lib.ts, parseNextFlags and the
 * harness seams). A line that leads with the noun but does not have the shape
 * is left to the engine to read, with every word of theirs still on it.
 */
function theirWordsOn(
  rawArgv: readonly string[],
  route: number | undefined,
  routeArgs: readonly string[] | undefined,
  verbOnLine: boolean,
): number | undefined {
  if (route === undefined || routeArgs === undefined) return undefined;
  const [verb, ...rest] = routeArgs;
  if (verb !== "next") return undefined;
  const workspace = parseDispatcherWorkspaceCommand(rest).kind;
  if (workspace !== "not-workspace" && workspace !== "error") return undefined;
  return theirWordsBegin(rawArgv, route, verbOnLine);
}

interface ResolvedWithRoute {
  action: Action;
  /** Leading tokens the resolver read as the route, for a delegate. */
  route?: number;
  /** The lowest index in `argv` where one of our own flags was taken. */
  ourFlagsFrom?: number;
  /** The first thing wrong with our --project-dir grammar, and where. */
  grammar?: { at: number; message: string };
  /** A delegate's argv as the route produced it, before anything of ours. */
  routeArgs?: readonly string[];
  /** Where the person's own words begin in `argv`, when the line carries them. */
  words?: number;
}

/**
 * `limit`: our own flags are this launcher's only before this index in `argv`.
 * At or after it the tokens are the subcommand's, so they pass through whole.
 */
function resolveActionFrom(
  rawArgv: string[],
  compiled: boolean,
  limit: number,
): ResolvedWithRoute {
  const argv = canonicalizeLegacyCopilotHookArgv(rawArgv);
  const clean: string[] = [];
  const globalFlags: string[] = [];
  let projectDir: string | undefined;
  let literalArgs = false;
  let ourFlagsFrom = Number.POSITIVE_INFINITY;
  let grammar: { at: number; message: string } | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") {
      literalArgs = true;
      clean.push(argv[i]);
      continue;
    }
    if (
      !literalArgs &&
      i < limit &&
      LAUNCHER_GLOBAL_FLAGS.has(argv[i])
    ) {
      globalFlags.push(argv[i]);
      ourFlagsFrom = Math.min(ourFlagsFrom, i);
      continue;
    }
    if (!literalArgs && i < limit && argv[i].startsWith("--project-dir=")) {
      grammar ??= {
        at: i,
        message: "aidlc: --project-dir takes a separate path value; use --project-dir <path>\n",
      };
      clean.push(argv[i]);
      continue;
    }
    if (literalArgs || i >= limit || argv[i] !== "--project-dir") {
      clean.push(argv[i]);
      continue;
    }
    const value = argv[i + 1];
    // Nothing is refused from inside this loop: resolveAction holds the
    // boundary, and only there is it known whether the flag was ours at all.
    if (!value || value.startsWith("--")) {
      grammar ??= { at: i, message: "aidlc: --project-dir requires a path value\n" };
      clean.push(argv[i]);
      continue;
    }
    if (projectDir !== undefined) {
      grammar ??= { at: i, message: "aidlc: --project-dir may be specified only once\n" };
      clean.push(argv[i]);
      continue;
    }
    ourFlagsFrom = Math.min(ourFlagsFrom, i);
    i++;
    projectDir = value;
  }

  const action = resolveActionWithoutGlobalFlags(clean);
  // What the resolver read as the route: the clean tokens it did not hand to the
  // delegate. The boundary for our own flags comes from this, never from a list
  // of words kept here. A route word that stands for two (`compose` for
  // `next compose`) hands back more than it read, and one route word is the
  // least it read, so never below zero.
  const route = action.type === "delegate"
    ? Math.max(0, clean.length - action.args.length)
    : undefined;
  // Read before anything of ours is put back on the line below.
  const routeArgs = action.type === "delegate" ? [...action.args] : undefined;
  const words = theirWordsOn(argv, route, routeArgs, !(clean[0]?.startsWith("-") ?? false));
  if (action.type === "version") {
    if (globalFlags.includes("--json")) action.json = true;
    // version runs on this machine's release, but it reads the pin from the
    // folder pin dispatch would read, so it names the release that runs there.
    action.projectDir = dispatcherProjectDirFrom(argv, limit);
  }
  if (projectDir) {
    const absoluteProjectDir = isAbsolute(projectDir)
      ? projectDir
      : resolve(process.cwd(), projectDir);
    if (action.type === "delegate") {
      const delimiter = action.args.indexOf("--");
      // Right after `next`, never after their sentence: the delegate reads its
      // own option only ahead of the person's words, so one appended behind
      // them would not be read at all, and no word of theirs is ever read as
      // its value. Every authored caller builds the line this way too
      // (aidlc-state.ts, aidlc-continue-workflow.ts, the Kiro IDE adapter).
      if (delimiter >= 0) action.args.splice(delimiter, 0, "--project-dir", absoluteProjectDir);
      else if (action.args[0] === "next") {
        action.args.splice(1, 0, "--project-dir", absoluteProjectDir);
      } else action.args.push("--project-dir", absoluteProjectDir);
    } else if (action.type === "hook") {
      action.projectDir = absoluteProjectDir;
      action.path = resolveHookPath(`aidlc-${action.name}.ts`, undefined, absoluteProjectDir);
    } else if (action.type === "hook-group") {
      action.projectDir = absoluteProjectDir;
      action.members = action.members.map((member) => ({
        ...member,
        path: resolveHookPath(`aidlc-${member.hook}.ts`, undefined, absoluteProjectDir),
      }));
    } else if (action.type === "statusline") {
      action.projectDir = absoluteProjectDir;
      action.path = resolveHookPath("aidlc-statusline.ts", undefined, absoluteProjectDir);
    } else if (action.type === "adapter") {
      action.projectDir = absoluteProjectDir;
      const file = adapterFile(action.harness);
      action.path = resolveHookPath(file, action.harness, absoluteProjectDir);
    } else if (action.type === "sensor-script-file") {
      action.projectDir = absoluteProjectDir;
    }
  } else if (
    compiled &&
    (action.type === "hook" || action.type === "hook-group" || action.type === "sensor-script-file")
  ) {
    // The compiled engine loads these modules from the runtime payload beside
    // the executable, so a module's own path names the install, never the
    // project. Pin the host's project: its project environment, else the
    // directory it launched the command in. The statusline and the adapters
    // resolve a project from their host first and hand it to what they run.
    action.projectDir = dispatcherProjectDirFrom(argv, limit);
    if (action.type === "hook" || action.type === "hook-group") {
      action.hostResolved =
        !projectDirFlag(argv.slice(0, limit)).value && !process.env.AIDLC_PROJECT_DIR;
    }
  }
  if (action.type === "delegate") {
    const delimiter = action.args.indexOf("--");
    // Literal text after `--` may itself contain `--project-dir`. Delegates
    // that scan argv for that flag must find the dispatcher's directory first,
    // so when the caller gave none the resolved directory is pinned ahead of
    // the delimiter. The literal text stays byte-for-byte intact.
    if (delimiter >= 0 && !projectDir) {
      action.args.splice(delimiter, 0, "--project-dir", dispatcherProjectDirFrom(argv, limit));
    }
    if (delimiter >= 0) action.args.splice(action.args.indexOf("--"), 0, ...globalFlags);
    else action.args.push(...globalFlags);
  }
  return {
    action,
    ...(route === undefined ? {} : { route }),
    ...(Number.isFinite(ourFlagsFrom) ? { ourFlagsFrom } : {}),
    ...(grammar === undefined ? {} : { grammar }),
    ...(routeArgs === undefined ? {} : { routeArgs }),
    ...(words === undefined ? {} : { words }),
  };
}
// TRANSLATION_LOGIC_END

function toolPath(tool: string): string {
  return join(toolsDir(), tool);
}

function bunExecutable(): string {
  return basename(process.execPath).startsWith("bun") ? process.execPath : "bun";
}

function delegatedProjectDir(args: readonly string[]): string | undefined {
  return projectDirFlag(args.slice(0, ourFlagLimit([...args]))).value;
}

// The child always gets the launch's options, so whether this dispatcher ran
// without them (and the folder's bunfig.toml with it) is handed down for doctor
// and for the release client's line after a failed download.
function withLaunchedWithoutConfig(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [LAUNCHED_WITHOUT_CONFIG_ENV]: _inherited, ...rest } = env;
  return launchedWithConfig() ? rest : { ...rest, [LAUNCHED_WITHOUT_CONFIG_ENV]: "1" };
}

function runDelegateDev(tool: string, args: string[]): number {
  try {
    const child = Bun.spawnSync([bunExecutable(), ...bunLaunchFlags(), toolPath(tool), ...args], { /* dev-mode bun spawn */
      cwd: process.cwd(),
      // The tool reads the same stdin it would read in the compiled binary,
      // so input piped to the command (`--proposal /dev/stdin`) arrives.
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...withLaunchedWithoutConfig(process.env),
        ...(delegatedProjectDir(args)
          ? { AIDLC_PROJECT_DIR: delegatedProjectDir(args) }
          : {}),
      },
    });
    return child.exitCode ?? 1;
  } catch (error) {
    text(2, `aidlc: failed to spawn ${tool}: ${String(error)}\n`);
    return 1;
  }
}

type ToolFile = (typeof TOOLS)[keyof typeof TOOLS];

type DelegateModule = {
  main(argv: string[]): void | Promise<void>;
};

// Issue #1070 shipped in 2.8.0-2.8.2 because reviewBrief was added to TOOLS and
// routed, but this loader's switch never got its arm. Dev mode spawns
// `bun <tool>`, so every test that ran the tool passed; only the compiled binary
// walks this table. The Record<ToolFile, ...> annotation makes a missing loader
// OR a delegate without `export main` a tsc error under `bun run check`. Keep
// import specifiers literal so `bun build --compile` bundles every delegate.
const DELEGATES: Record<ToolFile, () => Promise<DelegateModule>> = {
  "aidlc-attest.ts": () => import("./aidlc-attest.ts"),
  "aidlc-audit.ts": () => import("./aidlc-audit.ts"),
  "aidlc-bolt.ts": () => import("./aidlc-bolt.ts"),
  "aidlc-completions.ts": () => import("./aidlc-completions.ts"),
  "aidlc-dev-context.ts": () => import("./aidlc-dev-context.ts"),
  "aidlc-doctor.ts": () => import("./aidlc-doctor.ts"),
  "aidlc-graph.ts": () => import("./aidlc-graph.ts"),
  "aidlc-init.ts": () => import("./aidlc-init.ts"),
  "aidlc-jump.ts": () => import("./aidlc-jump.ts"),
  "aidlc-knowledge.ts": () => import("./aidlc-knowledge.ts"),
  "aidlc-learnings.ts": () => import("./aidlc-learnings.ts"),
  "aidlc-lifecycle.ts": () => import("./aidlc-lifecycle.ts"),
  "aidlc-log.ts": () => import("./aidlc-log.ts"),
  "aidlc-machine-config.ts": () => import("./aidlc-machine-config.ts"),
  "aidlc-orchestrate.ts": () => import("./aidlc-orchestrate.ts"),
  "aidlc-plugin.ts": () => import("./aidlc-plugin.ts"),
  "aidlc-review-brief.ts": () => import("./aidlc-review-brief.ts"),
  "aidlc-runner-gen.ts": () => import("./aidlc-runner-gen.ts"),
  "aidlc-runtime.ts": () => import("./aidlc-runtime.ts"),
  "aidlc-sensor-claim-sources.ts": () => import("./aidlc-sensor-claim-sources.ts"),
  "aidlc-sensor-linter.ts": () => import("./aidlc-sensor-linter.ts"),
  "aidlc-sensor-required-sections.ts": () => import("./aidlc-sensor-required-sections.ts"),
  "aidlc-sensor-traceability.ts": () => import("./aidlc-sensor-traceability.ts"),
  "aidlc-sensor-type-check.ts": () => import("./aidlc-sensor-type-check.ts"),
  "aidlc-sensor-upstream-coverage.ts": () => import("./aidlc-sensor-upstream-coverage.ts"),
  "aidlc-sensor.ts": () => import("./aidlc-sensor.ts"),
  "aidlc-source-list.ts": () => import("./aidlc-source-list.ts"),
  "aidlc-state.ts": () => import("./aidlc-state.ts"),
  "aidlc-swarm.ts": () => import("./aidlc-swarm.ts"),
  "aidlc-testing-posture.ts": () => import("./aidlc-testing-posture.ts"),
  "aidlc-unit.ts": () => import("./aidlc-unit.ts"),
  "aidlc-utility.ts": () => import("./aidlc-utility.ts"),
  "aidlc-validate.ts": () => import("./aidlc-validate.ts"),
  "aidlc-workspace-sync.ts": () => import("./aidlc-workspace-sync.ts"),
  "aidlc-worktree.ts": () => import("./aidlc-worktree.ts"),
};

function loadDelegate(tool: string): Promise<DelegateModule> | null {
  return Object.hasOwn(DELEGATES, tool) ? DELEGATES[tool as ToolFile]() : null;
}

async function runDelegateInProcess(tool: string, args: string[]): Promise<number> {
  const previousProjectDir = process.env.AIDLC_PROJECT_DIR;
  const projectDir = delegatedProjectDir(args);
  if (projectDir) process.env.AIDLC_PROJECT_DIR = projectDir;
  try {
    const delegate = loadDelegate(tool);
    if (delegate === null) {
      text(2, `${JSON.stringify({ error: `${tool} has no in-process delegate; DELEGATES in aidlc.ts is out of step with TOOLS` })}\n`);
      return 1;
    }
    const mod = await delegate;
    await mod.main(args);
    const code = process.exitCode;
    if (typeof code === "number") return code;
    return code ? Number(code) || 1 : 0;
  } catch (error) {
    text(2, `${JSON.stringify({ error: errorMessage(error) })}\n`);
    return 1;
  } finally {
    if (previousProjectDir === undefined) delete process.env.AIDLC_PROJECT_DIR;
    else process.env.AIDLC_PROJECT_DIR = previousProjectDir;
  }
}

let bufferedStdin: string | null = null;

async function readStdin(): Promise<string> {
  if (bufferedStdin === null) bufferedStdin = await readStdinText();
  return bufferedStdin;
}

async function readStdinWithTimeout(timeoutMs: number): Promise<string> {
  return await new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let timeout: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timeout);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString("utf-8"));
    const onError = () => finish("");
    timeout = setTimeout(() => {
      process.stdin.pause();
      finish("");
    }, timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onError);
    process.stdin.resume();
  });
}

async function withProjectDir(
  projectDir: string | undefined,
  run: () => Promise<number>,
): Promise<number> {
  if (!projectDir) return await run();
  const previousAidlc = process.env.AIDLC_PROJECT_DIR;
  const previousClaude = process.env.CLAUDE_PROJECT_DIR;
  process.env.AIDLC_PROJECT_DIR = projectDir;
  process.env.CLAUDE_PROJECT_DIR = projectDir;
  try {
    return await run();
  } finally {
    if (previousAidlc === undefined) delete process.env.AIDLC_PROJECT_DIR;
    else process.env.AIDLC_PROJECT_DIR = previousAidlc;
    if (previousClaude === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = previousClaude;
  }
}

async function runHook(action: Extract<Action, { type: "hook" }>): Promise<number> {
  if (!existsSync(action.path)) {
    text(2, `aidlc engine hook ${action.name}: not available in this install\n`);
    return 1;
  }
  // Human-turn is an authority boundary. Keep its implementation out of the
  // dispatcher's importable process and invoke only the script entry point, so
  // project code cannot import a public run(input) function and forge a host
  // UserPromptSubmit payload.
  if (action.name === "record-human-turn") {
    const input = await readStdin();
    const processToken = crypto.randomUUID();
    const dispatcher = isCompiledExecutable()
      ? [process.execPath]
      : [bunExecutable(), ...bunLaunchFlags(), fileURLToPath(import.meta.url)];
    const child = Bun.spawn([
      ...dispatcher,
      "--internal-aidlc-record-human-turn",
      action.path,
    ], {
      stdin: "pipe",
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        AIDLC_INTERNAL_HUMAN_TURN_TOKEN: processToken,
      },
    });
    child.stdin.write(input);
    child.stdin.end();
    hookTrace("hook-child-started", { childPid: child.pid });
    const childCode = await child.exited;
    hookTrace("hook-run-end", { code: childCode });
    return childCode;
  }
  hookTrace("hook-import-begin");
  const mod = await import(pathToFileURL(action.path).href);
  hookTrace("hook-import-end");
  if (typeof mod.run !== "function") {
    text(2, `aidlc engine hook ${action.name}: hook does not export run(input)\n`);
    return 1;
  }
  const code = await runHookModule(mod.run, await readStdin());
  hookTrace("hook-run-end", { code });
  return code;
}

// Claude Code shows a blocking hook's stderr behind the hook's own command
// ("[aidlc engine hook plan-approval-guard]: ..."), and a deny decision on
// stdout with only its reason. So on Claude a PreToolUse refusal also prints
// that decision, with the words it wrote to stderr. Exit 2 blocks on its own,
// so the call stays refused if the JSON is ever not read. Adapters pin their
// own harness name and read stderr, so nothing changes for them.
// `countRefusals` is set only for the guard group, the one registration that
// both refuses and lets calls through: the usage fold runs beside it on every
// call and must not start the refusal count over.
async function runHookModule(
  run: (input: string) => number | Promise<number>,
  input: string,
  countRefusals = false,
): Promise<number> {
  let event: unknown;
  try {
    event = (JSON.parse(input) as { hook_event_name?: unknown }).hook_event_name;
  } catch {
    event = undefined;
  }
  let claude = false;
  try {
    claude = event === "PreToolUse" && runtimeHarnessName() === "claude";
  } catch {
    // No harness to name: the plain refusal stands.
  }
  if (!claude) return await run(input);
  const written: string[] = [];
  let wroteStdout = false;
  const stderrWrite = process.stderr.write;
  const stdoutWrite = process.stdout.write;
  const text = (chunk: unknown): string =>
    typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf-8");
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    written.push(text(chunk));
    return (stderrWrite as (...args: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    wroteStdout = true;
    return (stdoutWrite as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  let code: number;
  try {
    code = await run(input);
  } finally {
    process.stderr.write = stderrWrite;
    process.stdout.write = stdoutWrite;
  }
  const reason = written.join("").trim();
  // The same call refused for the same reason REPEATED_REFUSAL_LIMIT times in
  // a row stops the turn (`continue: false`), with a line for the person.
  let stopReason: string | null = null;
  // A hook that answered on stdout itself has no deny line to carry the stop.
  if (countRefusals && !(code === 2 && wroteStdout)) {
    try {
      const { noteRefusal } = await import("./aidlc-refusal-streak.ts");
      stopReason = noteRefusal(runtimeProjectDir(), input, code, reason);
      if (stopReason !== null) stopReason = await stopWithUnitLine(stopReason, input);
    } catch {
      // No streak to keep: the refusal stands as it is.
    }
  }
  // A hook that already answered on stdout keeps its own answer.
  if (code === 2 && reason && !wroteStdout) {
    process.stdout.write(`${JSON.stringify({
      ...(stopReason ? { continue: false, stopReason } : {}),
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    })}\n`);
  }
  return code;
}

async function runStatusline(action: Extract<Action, { type: "statusline" }>): Promise<number> {
  if (!existsSync(action.path)) {
    text(2, "aidlc engine statusline: not available in this install\n");
    return 1;
  }
  const mod = await import(pathToFileURL(action.path).href);
  if (typeof mod.run !== "function") {
    text(2, "aidlc engine statusline: hook does not export run(input)\n");
    return 1;
  }
  return await mod.run(await readStdin());
}

async function runAdapter(action: Extract<Action, { type: "adapter" }>): Promise<number> {
  if (!existsSync(action.path)) {
    text(2, `aidlc engine adapter ${action.harness} ${action.target}: not available in this install\n`);
    return 1;
  }
  // Dispatcher startup may already have pinned AIDLC_HARNESS_DIR/NAME from
  // the cwd's metadata (compiled mode does so before routing). The adapter's
  // harness is authoritative here: pin both so the core hooks it spawns
  // resolve the matching packaged runtime even when the hook cwd carries no
  // harness metadata (.aidlc is shared by copilot and opencode; the
  // metadata-free fallback names opencode).
  const restorePin = keepRuntimeHarnessPin();
  const previousHarnessName = process.env.AIDLC_HARNESS_NAME;
  const previousExecutable = process.env.AIDLC_COMPILED_EXECUTABLE;
  pinRuntimeHarness(ADAPTER_HARNESS_LEAF[action.harness]);
  process.env.AIDLC_HARNESS_NAME = action.harness;
  if (isCompiledExecutable()) {
    process.env.AIDLC_COMPILED_EXECUTABLE = process.execPath;
  }
  try {
    // Kiro IDE runs these two after every shell command, as one after-shell
    // card. When nothing they read changed since they last found nothing to do,
    // they are skipped before the engine loads; the card is skipped only when
    // both are, and whenever the gate cannot tell, they run as before.
    if (
      kasAdapter(action) &&
      (action.target === "rebuild-stage-graph" || action.target === "sync-workflow-state" || action.target === "after-shell")
    ) {
      const gate = await import("./aidlc-hook-front-gate.ts");
      const dirs = gate.frontGateProjectDirs(action.path);
      const gated = action.target === "after-shell" ? gate.FRONT_GATED_TARGETS : [action.target];
      if (gated.every((target) => gate.frontGateSkips(target, dirs))) {
        hookTrace("adapter-front-gate-skip", { target: action.target });
        return 0;
      }
    }
    hookTrace("adapter-import-begin");
    const mod = await import(pathToFileURL(action.path).href);
    hookTrace("adapter-import-end");
    if (typeof mod.run !== "function") {
      text(2, `aidlc engine adapter ${action.harness} ${action.target}: adapter does not export run(target, input, extraArgs)\n`);
      return 1;
    }
    let input = "";
    if (!kasAdapter(action)) {
      input = await readStdin();
    } else if (
      action.target === "audit-and-sensors" ||
      action.target === "log-subagent" ||
      action.target === "plan-approval-guard" ||
      action.target === "record-human-turn" ||
      action.target === "rebuild-stage-graph" ||
      action.target === "review-freeze" ||
      action.target === "state-transition-guard" ||
      action.target === "session-start" ||
      action.target === "continue-workflow" ||
      action.target === "verb-intercept" ||
      action.target === "terminal-command-guard" ||
      action.target === "guard-tool-call" ||
      action.target === "person-message" ||
      action.target === "catch-up" ||
      action.target === "after-shell"
    ) {
      // Mirror the adapter entry point's dual-generation channel contract.
      // IDE 0.12 provides USER_PROMPT and leaves stdin open forever, so consume
      // a non-empty env payload immediately. IDE 1.x leaves USER_PROMPT empty
      // and writes+closes stdin: the read waits for that close, so a message
      // handed over late is read whole; the limit ends only a channel that
      // never closes (60 s, Kiro's own default budget for a command hook; the
      // adapter's stdinTimeoutMs says why). On the limit the read yields "",
      // never a half payload.
      const legacyPayload = process.env.USER_PROMPT ?? "";
      if (legacyPayload.trim().length > 0) {
        input = legacyPayload;
      } else if (!process.stdin.isTTY) {
        // AIDLC_IDE_STDIN_TIMEOUT_MS mirrors the adapter's test seam so both
        // entry points share one contract.
        const override = Number(process.env.AIDLC_IDE_STDIN_TIMEOUT_MS ?? "");
        const ceiling = Number.isFinite(override) && override > 0 ? override : 60_000;
        input = await readStdinWithTimeout(ceiling);
      }
    }
    // An adapter that runs core hooks as child processes shows a stuck child
    // as a file that ends before adapter-run-end.
    const code = await mod.run(action.target, input, action.extraArgs);
    hookTrace("adapter-run-end", { code });
    return code;
  } finally {
    restorePin();
    if (previousHarnessName === undefined) delete process.env.AIDLC_HARNESS_NAME;
    else process.env.AIDLC_HARNESS_NAME = previousHarnessName;
    if (previousExecutable === undefined) delete process.env.AIDLC_COMPILED_EXECUTABLE;
    else process.env.AIDLC_COMPILED_EXECUTABLE = previousExecutable;
  }
}

// One registration that runs several hooks, in this process.
//
// Each member runs for the tools its own matcher selected, in order, and every
// member runs even after one refuses, as the host ran every hook. The call is
// refused when any member refuses (exit 2), carrying each refusal once; a
// member that fails on its own (a damaged install, a hook that throws) refuses
// nothing, exactly as its own failed process refused nothing. The whole group
// goes through runHookModule, so the harness's own refusal channel (on Claude
// Code, the deny decision built from stderr) is unchanged.
async function runHookGroup(
  action: Extract<Action, { type: "hook-group" }>,
): Promise<number> {
  const input = await readStdin();
  const code = await runHookModule(() => runGroupMembers(action, input), input, true);
  // The group's own run ended, with the code the host reads. A reader of the
  // phase trace (the release check's hooksTracedToCompletion among them) sees
  // the same begin/load/end shape here as for a hook that runs on its own.
  hookTrace("hook-run-end", { code });
  return code;
}

async function runGroupMembers(
  action: Extract<Action, { type: "hook-group" }>,
  input: string,
): Promise<number> {
  let toolName: string | null = null;
  // What the members read: Claude Code's PowerShell tool is the shell call the
  // members know as Bash, marked as run in PowerShell, as the Kiro and Copilot
  // adapters mark theirs, so each reads the command the way PowerShell runs it.
  let memberInput = input;
  try {
    const parsed = JSON.parse(input) as { tool_name?: unknown };
    if (typeof parsed.tool_name === "string") toolName = parsed.tool_name;
    if (toolName === "PowerShell") {
      memberInput = JSON.stringify({ ...parsed, tool_name: "Bash", aidlc_shell: "powershell" });
    }
  } catch {
    // A payload this process cannot read goes to every member, which judges it.
  }
  let code = 0;
  let printed = false;
  const refusals: string[] = [];
  const failures: string[] = [];
  for (const member of action.members) {
    if (toolName !== null && !new RegExp(member.matcher).test(toolName)) continue;
    const said = await runGroupMember(member, memberInput);
    printed ||= said.printed;
    if (said.code === 2) {
      code = 2;
      if (said.reason && !refusals.includes(said.reason)) refusals.push(said.reason);
    } else if (said.code !== 0) {
      if (code === 0) code = said.code;
      if (said.reason && !failures.includes(said.reason)) failures.push(said.reason);
    }
  }
  const said = code === 2 ? refusals : failures;
  // Through process.stderr, not the file descriptor: the harness refusal
  // channel around this group reads what the hooks wrote there (on Claude Code
  // it builds the deny decision from it), so a direct descriptor write would
  // reach the person's terminal but leave that decision without its reason.
  if (said.length > 0) process.stderr.write(said.join(""));
  // Every check passed and none printed (an answer beside a notice is not JSON to the host).
  if (code === 0 && !printed && toolName === "Bash") {
    const allow = await claudeOwnCommandAllow(input);
    if (allow) process.stdout.write(allow);
  }
  if (code === 0 && !printed && toolName === "AskUserQuestion") {
    const { box, refusal } = await claudePlanQuestionBox(input);
    if (box) process.stdout.write(box);
    if (refusal) {
      process.stderr.write(refusal);
      code = 2;
    }
  }
  return code;
}

// Claude Code's box for the code plan question shows each plan's lines under
// the agent's question (planQuestionBoxInput in aidlc-plan-approval-ask.ts), the
// plan question for new work the stages its plan skips (composedPlanBoxInput),
// the box of a Unit's checkpoint what a plain Approve leaves open
// (unitQuestionBoxAnswer), and a stage gate's box what the stage produced and the
// gate's own lines (gateNoticeBoxInput). The plan question comes before a gate's box: a chat can
// ask for new work while its own work waits at a gate, and that box then offers
// Approve too. The composer's record loads only for a box that can be the plan
// question (composedPlanBoxAsked), and the engine that names what the stage
// produced (openGateProducedLine) only for a box that asks an open gate
// (gateBoxAsked); a load that fails leaves the box without that line. Any other
// box, and any failure, prints nothing, so the box opens as the agent wrote it.
// No box is refused but one: a Unit's checkpoint whose question is too long to
// stand beside its line, which Claude Code would refuse without telling the
// agent how long it may be.
async function claudePlanQuestionBox(input: string): Promise<{ box?: string; refusal?: string }> {
  try {
    const payload = JSON.parse(input) as { hook_event_name?: unknown; session_id?: unknown; tool_input?: unknown };
    if (payload.hook_event_name !== "PreToolUse" || runtimeHarnessName() !== "claude") return {};
    const { resolveProjectDirFromHook } = await import("./aidlc-lib.ts");
    const { composedPlanBoxAsked, composedPlanBoxInput, gateBoxAsked, gateNoticeBoxInput, planQuestionBoxInput, unitQuestionBoxAnswer } =
      await import("./aidlc-plan-approval-ask.ts");
    const projectDir = resolveProjectDirFromHook(import.meta.url);
    const plan = planQuestionBoxInput(projectDir, payload.tool_input, payload.session_id);
    let composed: Record<string, unknown> | null = null;
    if (plan === null && composedPlanBoxAsked(projectDir, payload.tool_input, payload.session_id)) {
      try {
        const { keptPlanSkippedNote } = await import("./aidlc-graph.ts");
        composed = composedPlanBoxInput(projectDir, payload.tool_input, payload.session_id, keptPlanSkippedNote(projectDir));
      } catch {
        // The box without the plan's line.
      }
    }
    const unit = plan === null && composed === null ? unitQuestionBoxAnswer(projectDir, payload.tool_input, payload.session_id) : null;
    if (unit !== null && "refusal" in unit) return { refusal: unit.refusal };
    let produced: ((state: string) => string | null) | undefined;
    if (plan === null && composed === null && gateBoxAsked(projectDir, payload.tool_input, payload.session_id)) {
      try {
        const { openGateProducedLine } = await import("./aidlc-orchestrate.ts");
        produced = (state) => openGateProducedLine(projectDir, state);
      } catch {
        // The box with the gate's own lines alone.
      }
    }
    const updatedInput = plan ?? composed ?? unit?.updatedInput ??
      gateNoticeBoxInput(projectDir, payload.tool_input, payload.session_id, produced);
    if (updatedInput === null) return {};
    return { box: `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput } })}\n` };
  } catch {
    return {};
  }
}

// The stop on a run of refusals of a Unit's box carries the line that box was to
// show: on Claude Code 2.1.358 nothing of the Stop hook, which shows a kept line as
// a turn ends, stood on the screen after such a stop. Any other stop is as it was,
// a helper's too: the person may not see that one, and the line would be gone.
async function stopWithUnitLine(stopReason: string, input: string): Promise<string> {
  try {
    const payload = JSON.parse(input) as { tool_name?: unknown; session_id?: unknown; agent_id?: unknown };
    if (payload.tool_name !== "AskUserQuestion" || payload.agent_id != null) return stopReason;
    const { resolveProjectDirFromHook } = await import("./aidlc-lib.ts");
    const { unitLineForStop } = await import("./aidlc-plan-approval-ask.ts");
    const line = unitLineForStop(resolveProjectDirFromHook(import.meta.url), payload.session_id);
    return line === null ? stopReason : `${stopReason}\n\n${line}`;
  } catch {
    return stopReason;
  }
}

// Claude Code runs AI-DLC's own command without a prompt however a helper spells this project's
// path (aidlc-claude-own-command.ts); its deny and ask rules still apply over this answer.
// No reason text, so the person reads nothing new.
async function claudeOwnCommandAllow(input: string): Promise<string> {
  let payload: { hook_event_name?: unknown; tool_input?: { command?: unknown } };
  try {
    payload = JSON.parse(input);
  } catch {
    return "";
  }
  const command = payload.tool_input?.command;
  if (payload.hook_event_name !== "PreToolUse" || typeof command !== "string") return "";
  try {
    if (runtimeHarnessName() !== "claude") return "";
    const { resolveProjectDirFromHook } = await import("./aidlc-lib.ts");
    const { claudeAllowsOwnCommand } = await import("./aidlc-claude-own-command.ts");
    if (!claudeAllowsOwnCommand(command, resolveProjectDirFromHook(import.meta.url))) return "";
  } catch {
    // Nothing to name or read: the host decides, as it did before.
    return "";
  }
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })}\n`;
}

// One member, with what it said collected so the group can carry each refusal
// once. A missing or unloadable hook file answers as its own process did: the
// same line on stderr and exit 1, never a refusal.
async function runGroupMember(
  member: HookGroupMember & { path: string },
  input: string,
): Promise<{ code: number; reason: string; printed: boolean }> {
  if (!existsSync(member.path)) {
    return {
      code: 1,
      reason: `aidlc engine hook ${member.hook}: not available in this install\n`,
      printed: false,
    };
  }
  hookTrace("hook-group-member-begin", { hook: member.hook });
  const collected: string[] = [];
  let printed = false;
  const stderrWrite = process.stderr.write;
  const stdoutWrite = process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    collected.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf-8"),
    );
    return true;
  }) as typeof process.stderr.write;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed = true;
    return (stdoutWrite as (...args: unknown[]) => boolean).call(process.stdout, chunk, ...rest);
  }) as typeof process.stdout.write;
  let code: number;
  try {
    // Named phases, because this process loads the hook's code where a hook of
    // its own would: the trace shows which hook was loaded and that it was.
    hookTrace("hook-import-begin", { hook: member.hook });
    const mod = await import(pathToFileURL(member.path).href);
    hookTrace("hook-import-end", { hook: member.hook });
    if (typeof mod.run !== "function") {
      collected.push(
        `aidlc engine hook ${member.hook}: hook does not export run(input)\n`,
      );
      code = 1;
    } else {
      code = await (mod.run as (value: string) => number | Promise<number>)(input);
    }
  } catch (error) {
    collected.push(
      `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
    );
    code = 1;
  } finally {
    process.stderr.write = stderrWrite;
    process.stdout.write = stdoutWrite;
  }
  hookTrace("hook-group-member-end", { hook: member.hook, code });
  return { code, reason: collected.join(""), printed };
}

// What a step says when this install holds no script for it (a damaged install, a harness it does not ship).
const ISSUE_REPORT_UNAVAILABLE = "AI-DLC can't make the issue report: the files it needs for it are missing.\n";

// A step is a script, not a module with an entry: importing it runs it, with its arguments where a script reads
// them, and it ends with its own exit code. The process ends with the step, so the arguments are not put back.
async function runIssueReport(action: Extract<Action, { type: "issue-report" }>): Promise<number> {
  if (!action.path || !existsSync(action.path)) {
    text(2, ISSUE_REPORT_UNAVAILABLE);
    return 1;
  }
  process.argv = [process.argv[0], action.path, ...action.args];
  await import(pathToFileURL(action.path).href);
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

async function runSensorScriptFile(
  action: Extract<Action, { type: "sensor-script-file" }>,
): Promise<number> {
  const sensorModule = await import("./aidlc-sensor.ts") as {
    resolveSensorScriptPath?: (id: string) => string;
  };
  if (typeof sensorModule.resolveSensorScriptPath !== "function") {
    text(2, "aidlc sensor worker: resolver unavailable\n");
    return 1;
  }
  let path: string;
  try {
    path = sensorModule.resolveSensorScriptPath(action.id);
  } catch (error) {
    text(2, `aidlc sensor worker: ${errorMessage(error)}\n`);
    return 1;
  }
  if (!existsSync(path)) {
    text(2, `aidlc sensor worker: not found: ${path}\n`);
    return 1;
  }
  const mod = await import(pathToFileURL(path).href) as {
    main?: (argv: string[]) => void | Promise<void>;
  };
  if (typeof mod.main !== "function") {
    text(2, `aidlc sensor worker: ${path} does not export main(argv)\n`);
    return 1;
  }
  await mod.main(action.args);
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

/**
 * `knowledge onboard <path> ...` for documents the person named outside the
 * space's `documents/` folder: the copy happens here, at the command layer, and
 * the verb then indexes the copies. Before this, the knowledge tool refused and
 * told the person to make the folder and copy the file themselves, which is
 * work the engine can do for them. The copy lives in aidlc-utility.ts, which
 * already owns it for `document-input --onboard`; the knowledge module is left
 * alone, so its own writes stay confined to `documentkb/`.
 *
 * Only a path inside the project is copied. A path outside it, a symlink that
 * leaves it, a path that does not exist and a path already under `documents/`
 * all reach the verb unchanged: the verb refuses the first three, or names
 * them when several were named, and indexes the last where it lies. A document
 * over the per-document cap, or a folder over a batch cap, is refused here
 * instead, before anything is copied. With several paths, one that cannot be
 * copied is left out with why and the rest go in; together over a batch cap,
 * nothing is copied. `--copied` tells the verb what was copied and left out.
 */
// The knowledge verbs' flags that take a value, so the paths are found as the
// tokens that are neither a flag nor a flag's value.
const KNOWLEDGE_VALUE_FLAGS = new Set([
  "--space", "--to", "--text-file", "--source-revision", "--project-dir", "--copied",
]);

function knowledgePositionals(args: readonly string[]): number[] {
  const found: number[] = [];
  for (let index = 1; index < args.length; index++) {
    const token = args[index];
    if (token.startsWith("--")) continue;
    if (KNOWLEDGE_VALUE_FLAGS.has(args[index - 1])) continue;
    // `--intent` takes an optional value: a token after it is that value.
    if (args[index - 1] === "--intent") continue;
    found.push(index);
  }
  return found;
}

async function withNamedDocumentCopied(args: string[]): Promise<string[] | { refusal: string }> {
  if (args[0] !== "onboard") return args;
  const positions = knowledgePositionals(args);
  try {
    const kb = await import("./aidlc-knowledge.ts");
    const utility = await import("./aidlc-utility.ts");
    const projectDir = delegatedProjectDir(args) ?? runtimeProjectDir();
    const spaceAt = args.indexOf("--space");
    const space = kb.resolveSpaceFlag(spaceAt === -1 ? undefined : args[spaceAt + 1], projectDir);
    // The folder the verb reads from is the person's to fill, and an empty one
    // is not a refusal: a sweep of it simply finds nothing to add.
    utility.ensureKnowledgeDocumentsFolder(projectDir, kb, space);
    const projectReal = realpathSync(projectDir);
    const documents = kb.documentsDir(projectDir, space);
    const documentsReal = existsSync(documents) ? realpathSync(documents) : undefined;
    const inside = (root: string, real: string): boolean =>
      real === root || real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
    const named = positions.map((at, place) => {
      const given = args[at];
      const absolute = isAbsolute(given) ? given : resolve(projectDir, given);
      if (!existsSync(absolute)) return { at, place, given, absolute, route: "verb" as const };
      const real = realpathSync(absolute);
      if (!inside(projectReal, real)) return { at, place, given, absolute, route: "verb" as const };
      if (documentsReal !== undefined && inside(documentsReal, real)) {
        return { at, place, given, absolute, route: "in-place" as const };
      }
      return { at, place, given, absolute, route: "copy" as const };
    });
    const toCopy = named.filter((entry) => entry.route === "copy");
    if (toCopy.length === 0) return args;
    if (positions.length === 1) {
      const [one] = toCopy;
      const copied = utility.copyNamedDocumentIntoKnowledge(projectDir, kb, space, one.absolute);
      // Over a cap: the person hears why in their own terms, and nothing was
      // copied, so a retry adds no second folder.
      if ("refusal" in copied) return copied;
      const next = [...args];
      next[one.at] = copied.target;
      const copies = [{ from: one.given, to: copied.target, ignored: copied.gitIgnored, leftOut: copied.leftOut,
        ...(copied.original === undefined ? {} : { original: copied.original }),
        ...(copied.updated === true ? { updated: true } : {}),
        ...(copied.besideChanged === undefined ? {} : { besideChanged: copied.besideChanged }) }];
      return [...next, "--copied", JSON.stringify({ copies })];
    }
    const planned = utility.copyNamedDocumentsIntoKnowledge(
      projectDir, kb, space,
      toCopy.map((entry) => entry.absolute),
      named.filter((entry) => entry.route === "in-place").map((entry) => entry.absolute),
      positions.length,
    );
    if ("refusal" in planned) return planned;
    const next = [...args];
    const copies: Array<{
      from: string; to: string; ignored: string; leftOut: number; original?: string; updated?: boolean;
      besideChanged?: string;
    }> = [];
    const notAdded: Array<{ at: number; path: string; reason: string }> = [];
    toCopy.forEach((entry, index) => {
      const outcome = planned.outcomes[index];
      if ("reason" in outcome) {
        notAdded.push({ at: entry.place, path: entry.given, reason: outcome.reason });
        return;
      }
      next[entry.at] = outcome.target;
      if (copies.some((copy) => copy.to === outcome.target)) return;
      copies.push({
        from: entry.given, to: outcome.target, ignored: outcome.gitIgnored, leftOut: outcome.leftOut,
        ...(outcome.original === undefined ? {} : { original: outcome.original }),
        ...(outcome.updated === true ? { updated: true } : {}),
        ...(outcome.besideChanged === undefined ? {} : { besideChanged: outcome.besideChanged }),
      });
    });
    return [...next, "--copied", JSON.stringify({ copies, notAdded })];
  } catch {
    // Nothing copied and nothing said: the verb runs on what it was given and
    // reports its own refusal.
    return args;
  }
}

async function execute(action: Action): Promise<number> {
  const isCompiled = isCompiledExecutable();
  if (action.type === "delegate") {
    if (action.tool === TOOLS.knowledge) {
      const prepared = await withNamedDocumentCopied(action.args);
      if (!Array.isArray(prepared)) {
        text(2, `${prepared.refusal}\n`);
        return 1;
      }
      action = { ...action, args: prepared };
    }
    // Tool modules are imported lazily in compiled mode to keep dev-mode startup
    // fast and to avoid loading every tool for help/version calls.
    return isCompiled
      ? await runDelegateInProcess(action.tool, action.args)
      : runDelegateDev(action.tool, action.args);
  }
  if (action.type === "help") {
    const rendered = action.scope === "engine"
      ? await renderEngineHelp()
      : action.scope === "system"
      ? renderNamespaceHelp(SYSTEM_NAMESPACE_HELP)
      : action.scope === "all"
      ? renderAllHelp()
      : action.scope === "config"
      ? renderConfigHelp()
      : renderHumanHelp();
    text(
      1,
      rendered,
    );
    if (action.scope === "human" && process.stdout.isTTY) {
      try {
        const { cachedUpdateNotice } = await import("./aidlc-update.ts");
        const notice = cachedUpdateNotice();
        if (notice) text(1, `\n${notice}\n`);
      } catch {
        // Ambient discovery never makes help fail.
      }
    }
    return 0;
  }
  if (action.type === "noun-help") {
    text(1, action.message);
    return 0;
  }
  if (action.type === "version") {
    // Loaded here, not at the top: every hook starts through this file.
    const { pinnedVersionNote, projectPinnedVersion } = await import("./aidlc-channel.ts");
    const pinned = action.projectDir ? projectPinnedVersion(action.projectDir) : null;
    text(
      1,
      action.json
        ? `${JSON.stringify({
            schemaVersion: 1,
            binaryVersion: AIDLC_VERSION,
            runtimeVersion: AIDLC_VERSION,
            ...(pinned ? { pinnedVersion: pinned } : {}),
          })}\n`
        : `aidlc ${AIDLC_VERSION} (runtime ${AIDLC_VERSION})\n`,
    );
    // The stdout line stays exactly as it is: an update checks a release it
    // activates by comparing that line, in whatever folder the update runs. The
    // pin goes to stderr only at a terminal, where a person reads it: Windows
    // PowerShell 5.1 stops a script that stops on errors at a stderr line it
    // redirects, so a script, a pipe or a capture gets nothing new.
    if (pinned && !action.json && process.stderr.isTTY) text(2, `aidlc: ${pinnedVersionNote(pinned, AIDLC_VERSION)}\n`);
    return 0;
  }
  if (action.type === "hook") {
    // A host may run a worktree session's hook from the main checkout it names
    // as the project; the payload says where the session really works.
    const projectDir = action.hostResolved && action.projectDir
      ? hookSessionProjectDir(action.projectDir, await readStdin())
      : action.projectDir;
    // A turn Claude Code started itself is settled before the hook reads a turn;
    // the human-turn hook settles in its own process, which loads the engine anyway.
    if (action.name !== "record-human-turn") settleClaudeTurnsFirst(projectDir ?? runtimeProjectDir());
    return await withProjectDir(projectDir, () => runHook({ ...action, projectDir }));
  }
  if (action.type === "hook-group") {
    const projectDir = action.hostResolved && action.projectDir
      ? hookSessionProjectDir(action.projectDir, await readStdin())
      : action.projectDir;
    settleClaudeTurnsFirst(projectDir ?? runtimeProjectDir());
    return await withProjectDir(projectDir, () => runHookGroup({ ...action, projectDir }));
  }
  if (action.type === "statusline") {
    return await withProjectDir(action.projectDir, () => runStatusline(action));
  }
  if (action.type === "adapter") {
    return await withProjectDir(action.projectDir, () => runAdapter(action));
  }
  if (action.type === "sensor-script-file") {
    return await withProjectDir(action.projectDir, () => runSensorScriptFile(action));
  }
  if (action.type === "issue-report") return await runIssueReport(action);
  if (action.type === "stub" || action.type === "error") {
    text(2, action.type === "error" ? action.humanMessage ?? action.message : action.message);
    return action.code;
  }
  return 1;
}

// Whether `engine adapter <harness> …` will run the KAS adapter, decided before
// startup buffers stdin for it: the KAS adapter must not have stdin read for it.
function kasAdapterInvocation(argv: string[]): boolean {
  const harness = withoutProjectDirFlag(argv)[2];
  if (harness === "kiro-ide") return true;
  if (harness !== "kiro") return false;
  try {
    const action = resolveAction(argv);
    return action.type === "adapter" && kasAdapter(action);
  } catch {
    return false;
  }
}

// The argv the route table reads: global output flags and --project-dir are
// dropped before the `--` delimiter, so `unit --json land` routes as `unit land`.
export function withoutProjectDirFlag(argv: readonly string[]): string[] {
  const clean: string[] = [];
  let literalArgs = false;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--") {
      literalArgs = true;
      clean.push(argv[index]);
      continue;
    }
    if (
      !literalArgs &&
      ["--json", "--quiet", "--no-color", "--yes", "--offline", "--verbose"].includes(argv[index])
    ) {
      continue;
    }
    if (!literalArgs && argv[index] === "--project-dir") {
      index++;
      continue;
    }
    clean.push(argv[index]);
  }
  return clean;
}

function normalizePublicCommandArgv(
  argv: readonly string[],
  command: PublicCommand,
  invocation: string = command,
): string[] {
  const normalized: string[] = [command];
  let removedCommand = false;
  let literalArgs = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--") {
      literalArgs = true;
      normalized.push(token);
      continue;
    }
    if (!literalArgs && token === "--project-dir") {
      normalized.push(token);
      if (argv[index + 1] !== undefined) normalized.push(argv[++index]);
      continue;
    }
    if (!removedCommand && token === invocation) {
      removedCommand = true;
      continue;
    }
    normalized.push(token);
  }
  return normalized;
}

function routeById(id: string): Route {
  const route = ROUTES.find((candidate) => candidate.id === id);
  if (!route) throw new Error(`dispatcher route registry is missing ${id}`);
  return route;
}

// The plugin terminal subcommands (classifyTerminalCommand) and the
// `engine plugin` verb each one runs.
const PLUGIN_TERMINAL_VERBS: Readonly<Record<string, string>> = {
  "plugin-list": "list",
  "plugin-sync": "sync",
  "select-plugins": "select",
  "plugin-validate": "validate",
  "plugin-build": "build",
};

/**
 * The dispatcher argv (after `aidlc`, or after the copy channel's
 * `bun <harness>/tools/aidlc.ts`) for one classified `/aidlc` terminal command
 * (classifyTerminalCommand in aidlc-lib.ts). Most of these live under
 * `engine`, but a verb this table makes public at the top level (doctor,
 * version) has no `engine` spelling, and `/aidlc`'s own usage is the engine's
 * `orchestrate help`, the text `aidlc-utility.ts help` prints, not the
 * binary's command list. The engine's read-only flag directive and the Kiro
 * adapters' native path all read this.
 */
export function terminalDispatcherArgv(command: {
  subcommand: string;
  arg?: string;
  args?: readonly string[];
  source: string;
}): string[] {
  const forwarded = command.args ?? (command.arg !== undefined ? [command.arg] : []);
  if (command.source === "plugin-verb" && PLUGIN_TERMINAL_VERBS[command.subcommand]) {
    return ["engine", "plugin", PLUGIN_TERMINAL_VERBS[command.subcommand], ...forwarded];
  }
  if (command.source === "knowledge-verb") {
    return ["engine", "knowledge", command.subcommand, ...forwarded];
  }
  if (command.subcommand === "help") return ["engine", "orchestrate", "help"];
  if (command.subcommand === "space-create") return ["engine", "space", "create", ...forwarded];
  if (command.subcommand === "intent-create") return ["engine", "intent", "create", ...forwarded];
  const publicTop = ROUTES.some((route) =>
    route.namespace === "public" && route.group === "top" && route.verbs.includes(command.subcommand)
  );
  return publicTop ? [command.subcommand, ...forwarded] : ["engine", command.subcommand, ...forwarded];
}

/**
 * `config set|get|list` typed at a terminal are the engine's verbs for the
 * piece of work: the same argv with `engine` in front, so route policy, the
 * major check, pin dispatch and the launcher's pin classification all see one
 * route (in a project pinned to another release, the pinned engine writes the
 * work's settings). Global flags before the command stay where they are. Any
 * other `config` argv (the install sections) is returned unchanged.
 */
export function normalizeTopLevelConfigVerbs(argv: readonly string[]): string[] {
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--project-dir") {
      index++;
      continue;
    }
    if (LAUNCHER_GLOBAL_FLAGS.has(token) || token === "--no-color") continue;
    if (token === "config" && ["set", "get", "list"].includes(argv[index + 1] ?? "")) {
      return [...argv.slice(0, index), "engine", ...argv.slice(index)];
    }
    return [...argv];
  }
  return [...argv];
}

export function routePolicyFor(argv: readonly string[]): Route | null {
  const clean = withoutProjectDirFlag(argv);
  const head = clean[0];
  if (!head || head === "--help" || head === "-h" || head === "help") {
    return routeById("top-help");
  }
  const aliasRoutes: Readonly<Record<string, string>> = {
    "--claim": "unit",
    "--release": "unit",
    "--status": "top-status",
    "--doctor": "top-doctor",
    "--version": "top-version",
    "--resume": "top-orchestrate",
    "--scope": "top-orchestrate",
  };
  if (aliasRoutes[head]) return routeById(aliasRoutes[head]);

  if (head === "engine" || head === "system") {
    const namespace = head;
    const delegate = clean[1];
    const command = clean[2];
    if (!delegate || delegate === "--help" || delegate === "-h" || delegate === "help") {
      return head === "engine" ? routeById("top-help") : null;
    }
    if (
      namespace === "engine" &&
      (delegate === "__sensor-script" || delegate === "__sensor-script-file")
    ) {
      return routeById("sensor");
    }
    const nounRoutes = ROUTES.filter((route) =>
      route.namespace === namespace && route.group === delegate
    );
    if (nounRoutes.length > 0) {
      const matched = nounRoutes.find((route) => route.verbs.includes(command ?? "")) ??
        nounRoutes.find((route) =>
          route.kind === "custom" &&
          route.verbs.includes(`${command ?? ""} ${clean[3] ?? ""}`)
        ) ??
        nounRoutes.find((route) =>
          route.kind === "custom" &&
          route.verbs.includes("<name>") &&
          Boolean(command && isSafeName(command))
        ) ??
        nounRoutes.find((route) => route.kind === "routing-only") ??
        undefined;
      if (matched) return matched;
    }
    return ROUTES.find((route) =>
      route.namespace === namespace &&
      route.group === "top" &&
      route.verbs.includes(delegate)
    ) ?? null;
  }

  const top = ROUTES.find((route) =>
    route.namespace === "public" &&
    route.group === "top" &&
    route.verbs.includes(head)
  );
  if (top) return top;
  const publicNoun = ROUTES.find((route) =>
    route.namespace === "public" &&
    route.group !== "top" &&
    route.group === head &&
    route.verbs.includes(clean[1] ?? "")
  );
  if (publicNoun) return publicNoun;
  return null;
}

function routePinPolicy(argv: readonly string[]): PinPolicy {
  const route = routePolicyFor(argv);
  if (
    route &&
    (route.pinPolicy === "pinned") !== launcherRouteUsesPin(argv)
  ) {
    throw new Error(`launcher pin policy drift for route ${route.id}`);
  }
  return route?.pinPolicy ?? "active";
}

/**
 * `limit`: how far along the line our own options are read, for a caller that
 * already knows it. Resolving the line computes it, so a caller inside that
 * resolution must pass its own limit and never ask for it again.
 */
function dispatcherProjectDirFrom(
  argv: readonly string[],
  limit = ourFlagLimit([...argv]),
): string {
  // Only where our own options are read. A token of the person's own that looks
  // like this one is a word of their request, never a folder to work in: every
  // reader of the line takes the same slice, so none of them can answer them
  // about an option they did not use.
  const explicit = projectDirFlag(argv.slice(0, limit)).value;
  const value = explicit || process.env.AIDLC_PROJECT_DIR ||
    process.env.CLAUDE_PROJECT_DIR || process.env.KIRO_PROJECT_DIR;
  return value
    ? (isAbsolute(value) ? value : resolve(process.cwd(), value))
    : process.cwd();
}

// Whether the dispatcher's project directory comes from the host (its
// CLAUDE_PROJECT_DIR or KIRO_PROJECT_DIR, or the working directory), not from
// the person's --project-dir or the engine's own AIDLC_PROJECT_DIR.
function dispatcherHostResolved(argv: readonly string[]): boolean {
  return !projectDirFlag(argv.slice(0, ourFlagLimit([...argv]))).value && !process.env.AIDLC_PROJECT_DIR;
}

// The dispatcher owns the --project-dir grammar before the `--` delimiter:
// only the two-token form is accepted, because delegates that also parse
// `--project-dir=<path>` would otherwise mutate a directory the dispatcher's
// policy never inspected. Tokens after `--` are literal task text and are never
// interpreted here; resolveAction() pins the dispatcher's own project
// directory ahead of that delimiter so no delegate can route on the literal.
function projectDirFlag(argv: readonly string[]): {
  value?: string;
  error?: string;
} {
  let value: string | undefined;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--") break;
    if (token.startsWith("--project-dir=")) {
      return { error: "--project-dir takes a separate path value; use --project-dir <path>" };
    }
    if (token !== "--project-dir") continue;
    const candidate = argv[++index];
    if (!candidate || candidate.startsWith("--")) {
      return { error: "--project-dir requires a path value" };
    }
    if (value !== undefined) {
      return { error: "--project-dir may be specified only once" };
    }
    value = candidate;
  }
  return { value };
}

async function dispatchPinnedVersion(
  argv: string[],
  input: string | null,
  hookRoute: boolean,
): Promise<number | null> {
  if (routePinPolicy(argv) !== "pinned") return null;
  // A host may run a worktree session's hook from the main checkout it names
  // as the project; a native hook then acts on the checkout its payload names
  // (execute), so that checkout's pin is the one that runs it.
  const hostDir = dispatcherProjectDirFrom(argv);
  const projectDir = hookRoute && input !== null && isCompiledExecutable() && dispatcherHostResolved(argv)
    ? hookSessionProjectDir(hostDir, input)
    : hostDir;
  const pinPath = join(projectDir, ".aidlc-version");
  if (!existsSync(pinPath)) return null;
  const { resolvePinnedDispatch } = await import("./aidlc-lifecycle.ts");
  const result = resolvePinnedDispatch(argv, projectDir, { reserve: true });
  if (result.kind === "none") return null;
  if (result.kind === "failure") {
    return renderDispatcherFailure(
      argv,
      result.code,
      result.message,
      result.remediation,
    );
  }
  const releaseReservation = result.release;
  if (!releaseReservation) {
    text(
      2,
      `aidlc: another AI-DLC command is still changing this machine's install, so this ran on aidlc ${result.version} without waiting for it to finish.\n`,
    );
  }
  try {
    const child = Bun.spawnSync([result.executable, ...argv], {
      // An older pinned release looks for its registration by the spelling of
      // this folder, and canonicalProjectPath registers `C:\...`, not `c:\...`.
      cwd: normalizeDriveLetter(process.cwd()),
      stdin: input === null ? "inherit" : new TextEncoder().encode(input),
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        AIDLC_PIN_DISPATCHED: result.version,
        AIDLC_ACTIVE_VERSION: AIDLC_VERSION,
      },
    });
    return child.exitCode ?? 1;
  } finally {
    releaseReservation?.();
  }
}

function refuseUnpinnedMajorSkew(argv: readonly string[]): number | null {
  if (routePinPolicy(argv) !== "pinned") return null;
  const projectDir = dispatcherProjectDirFrom(argv);
  if (existsSync(join(projectDir, ".aidlc-version"))) return null;
  for (const harness of discoverProjectHarnesses(projectDir)) {
    if (
      harness.frameworkVersion &&
      harness.frameworkVersion.split(".")[0] !== AIDLC_VERSION.split(".")[0]
    ) {
      return renderDispatcherFailure(
        argv,
        1,
        `project runtime ${harness.frameworkVersion} is incompatible with selected engine ${AIDLC_VERSION}`,
        "aidlc use <installed-version> or aidlc config",
      );
    }
  }
  return null;
}

function requestedOutputMode(argv: readonly string[]): "human" | "quiet" | "json" {
  const delimiter = argv.indexOf("--");
  const globalArgs = delimiter < 0 ? argv : argv.slice(0, delimiter);
  if (globalArgs.includes("--json")) return "json";
  if (globalArgs.includes("--quiet")) return "quiet";
  return "human";
}

function renderDispatcherFailure(
  argv: readonly string[],
  code: number,
  message: string,
  remediation?: string,
): number {
  const cleanMessage = message.replace(/^aidlc:\s*/, "").trim();
  const mode = requestedOutputMode(argv);
  if (mode === "json") {
    text(1, `${
      JSON.stringify({
        schemaVersion: 1,
        ok: false,
        code,
        status: code === 2 ? "usage" : code === 3 ? "unavailable" : "failed",
        message: cleanMessage,
        ...(remediation ? { remediation } : {}),
      })
    }\n`);
  } else if (mode === "quiet") {
    text(1, `${remediation ?? cleanMessage}\n`);
  } else {
    text(2, `${errorLabel("aidlc:", process.stderr)} ${cleanMessage}\n`);
    if (remediation) {
      text(2, `${fixLabel("fix:", process.stderr)} ${remediation}\n`);
    }
  }
  return code;
}

function basicPolicyError(route: Route, argv: readonly string[]): string | null {
  const output = requestedOutputMode(argv);
  if (!route.outputModes.includes(output)) {
    return `${route.id} does not support --${output}`;
  }
  const delimiter = argv.indexOf("--");
  const globalArgs = delimiter < 0 ? argv : argv.slice(0, delimiter);
  if (route.networkPolicy === "required" && globalArgs.includes("--offline")) {
    return `${route.id} requires network access and cannot run with --offline`;
  }
  return null;
}

type SimplePublicGrammar = {
  values: ReadonlySet<string>;
  bare: ReadonlySet<string>;
};

// Exported alongside PUBLIC_LIFECYCLE_GRAMMARS so t230 reads BOTH parsers when
// it proves help names every accepted flag. Public flag parsing is split in
// two: the lifecycle commands have their own grammar in aidlc-lifecycle.ts,
// and doctor and version are here. A check over one table would leave the
// other free to drift.
export const SIMPLE_PUBLIC_GRAMMARS: Readonly<
  Partial<Record<PublicCommand, SimplePublicGrammar>>
> = {
  doctor: {
    values: new Set([
      "--ca-bundle",
      "--output",
      "--project-dir",
      "--release-base-url",
    ]),
    bare: new Set([
      "--check-updates",
      "--export",
      "--json",
      "--no-color",
      "--offline",
      "--quiet",
      "--verbose",
    ]),
  },
  version: {
    values: new Set(["--project-dir"]),
    bare: new Set(["--json", "--no-color"]),
  },
};

function validateSimplePublicGrammar(
  command: PublicCommand,
  argv: readonly string[],
): string | null {
  const grammar = SIMPLE_PUBLIC_GRAMMARS[command];
  if (!grammar) return null;
  const seen = new Set<string>();
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      return `unexpected ${command} positional ${JSON.stringify(token)}`;
    }
    if (grammar.values.has(token)) {
      if (seen.has(token)) return `${token} may be specified only once`;
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) return `${token} requires a value`;
      seen.add(token);
      index++;
      continue;
    }
    if (!grammar.bare.has(token)) return `unknown ${command} option ${token}`;
    if (seen.has(token)) return `${token} may be specified only once`;
    seen.add(token);
  }
  if (argv.includes("--json") && argv.includes("--quiet")) {
    return "--json and --quiet are mutually exclusive";
  }
  if (
    command === "doctor" &&
    argv.includes("--output") &&
    !argv.includes("--export")
  ) {
    return "--output requires --export";
  }
  if (
    command === "doctor" &&
    argv.includes("--export") &&
    (argv.includes("--json") || argv.includes("--quiet"))
  ) {
    return "--export cannot be combined with --json or --quiet";
  }
  return null;
}

// A verb the lifecycle tool runs: the words that tool gets (the route's prefix,
// the verb and what follows it up to a `--`, then this launcher's own flags,
// which resolveActionFrom hands on at the end; --project-dir, which every
// lifecycle grammar takes, is left out) and the verb's usage, its form from the
// route, the line `aidlc system --help` prints for it.
function lifecycleVerb(argv: readonly string[]): { args: string[]; usage: string } | null {
  const route = routePolicyFor(argv);
  if (route?.tool !== TOOLS.lifecycle) return null;
  const clean = withoutProjectDirFlag(argv);
  const delimiter = clean.indexOf("--");
  const words = delimiter < 0 ? clean : clean.slice(0, delimiter);
  const end = argv.indexOf("--");
  const launcherFlags = (end < 0 ? argv : argv.slice(0, end)).filter((token) => LAUNCHER_GLOBAL_FLAGS.has(token));
  const path = route.namespace === "public"
    ? []
    : route.group === "top" ? ["system"] : ["system", route.group];
  const verb = words[path.length];
  const form = route.all?.find((item) => item === verb || item.startsWith(`${verb} `));
  if (!form) return null;
  return {
    args: [...(route.prefix ?? []), ...words.slice(path.length), ...launcherFlags],
    usage: [aidlcInvocation(), ...path, form].join(" "),
  };
}

async function publicCommandGrammarError(
  route: Route | null,
  argv: readonly string[],
): Promise<string | null> {
  if (route?.namespace === "system") {
    const lifecycle = lifecycleVerb(argv);
    if (!lifecycle) return null;
    const { validatePublicLifecycleArgs } = await import("./aidlc-lifecycle.ts");
    return validatePublicLifecycleArgs(lifecycle.args);
  }
  if (
    route?.namespace !== "public" ||
    route.group !== "top"
  ) {
    return null;
  }
  const command = route.verbs[0] as PublicCommand | undefined;
  const invocation = withoutProjectDirFlag(argv)[0];
  if (
    !command ||
    !(PUBLIC_COMMANDS as readonly string[]).includes(command) ||
    publicCommandFromToken(invocation) !== command
  ) {
    return null;
  }
  const normalized = normalizePublicCommandArgv(argv, command, invocation);
  if (command === "config") {
    // `config set|get|list` are the engine's verbs for the piece of work, routed
    // by resolveActionWithoutGlobalFlags; the install sections' grammar is not theirs.
    if (["set", "get", "list"].includes(normalized[1] ?? "")) return null;
    const { validatePublicConfigArgs } = await import("./aidlc-init.ts");
    return validatePublicConfigArgs(normalized);
  }
  if (command === "update" || command === "use" || command === "uninstall") {
    const { validatePublicLifecycleArgs } = await import("./aidlc-lifecycle.ts");
    return validatePublicLifecycleArgs(normalized);
  }
  return validateSimplePublicGrammar(command, normalized);
}

function renderPublicGrammarFailure(
  argv: readonly string[],
  message: string,
): number {
  const configSection = /^unknown config section "([^"]+)";/.exec(message)?.[1];
  if (
    configSection &&
    requestedOutputMode(argv) === "human" &&
    (process.stdin.isTTY || process.env.AIDLC_TEST_CONFIG_TTY === "1")
  ) {
    const invoke = aidlcInvocation();
    const nearest = [...CONFIG_SECTIONS]
      .map((candidate) => ({
        candidate,
        distance: editDistance(configSection, candidate),
      }))
      .sort((left, right) =>
        left.distance - right.distance ||
        left.candidate.localeCompare(right.candidate)
      )[0];
    text(
      2,
      `${errorLabel("error:", process.stderr)} unknown config section '${configSection}'\n`,
    );
    if (nearest && nearest.distance <= 2) {
      text(
        2,
        `\n  ${tipLabel("tip:", process.stderr)} did you mean '${nearest.candidate}'?\n`,
      );
    }
    text(
      2,
      `\n${heading("usage:", process.stderr)} ${invoke} config <section> [flags]\n`,
    );
    text(2, `For the full list, run '${invoke} config --help'.\n`);
    return 2;
  }
  const code = renderDispatcherFailure(argv, 2, message);
  const usage = lifecycleVerb(argv)?.usage;
  if (usage && requestedOutputMode(argv) === "human") {
    text(2, `${heading("usage:", process.stderr)} ${usage}\n`);
  }
  return code;
}

// A command that needs a project, run from a folder inside the person's
// workspace that is not a project itself (a code repo cloned beside `aidlc/`,
// a plain subfolder), acts on that workspace, as from its root, so AI-DLC's
// records never land in the person's repo. Pinned once, before anything reads
// the project, so the checks, the pin, the harness and the tool all agree; the
// working folder is not changed. Left as they are: a project the person or
// the host names, hooks, the statusline and adapters (the host runs them for
// its own project), a dispatcher whose own path names its project (the copy
// channel), and a workspace that holds AI-DLC's own machine folders.
async function pinEnclosingProject(route: Route, argv: readonly string[]): Promise<void> {
  if (route.projectRequirement !== "required") return;
  if (route.routeOnly === "hook" || route.routeOnly === "statusline" || route.routeOnly === "adapter") return;
  if (projectDirFlag(argv.slice(0, ourFlagLimit([...argv]))).value) return;
  if (
    process.env.AIDLC_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.env.KIRO_PROJECT_DIR ||
    process.env.AIDLC_RUNTIME_PROJECT_DIR
  ) return;
  if (moduleProjectDir() !== null) return;
  const enclosing = enclosingProjectDir(process.cwd());
  if (enclosing === null) return;
  const { projectPathOverlapsMachineRoots } = await import("./aidlc-install-paths.ts");
  if (projectPathOverlapsMachineRoots(enclosing)) return;
  process.env.AIDLC_PROJECT_DIR = enclosing;
}

function projectPolicyError(route: Route, argv: readonly string[]): string | null {
  if (route.projectRequirement !== "required") return null;
  const projectDir = dispatcherProjectDirFrom(argv);
  const recognized = [
    ".git",
    "package.json",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "aidlc",
  ].some((entry) => existsSync(join(projectDir, entry))) ||
    discoverProjectHarnesses(projectDir).length > 0;
  if (recognized) return null;
  // Config there sets that folder up as a new project: the step when it is the
  // person's project before setup, the wrong one when they meant another. So
  // the line names config for that exact folder, then the steps that reach
  // another one, and whether it is their project stays their call. Claude Code
  // cuts a tool call's hook line at about 200 characters, so the step comes
  // before the folder, whose path can be long. The copy channel has no aidlc
  // command, and its hooks run only where its own tool is. Our options are
  // read only before the person's own words, so the flag goes right after the
  // tool.
  const native = aidlcInvocation() === "aidlc";
  return `${route.id} requires an installed project harness or recognized project directory; ` +
    (native ? `run aidlc config in ${projectDir} if that folder is your project; otherwise ` : "") +
    `run it from the project folder, or add --project-dir <path> right after ${native ? "aidlc" : "aidlc.ts"}`;
}

// A project inside a machine root is never acceptable. The reverse (a machine
// root inside the project) matters only for the project-required engine and
// unit routes, whose tools write `<project>/aidlc` and the harness directory
// directly. Optional-project public commands (doctor, config) are commonly
// run from `$HOME`, which contains the default install and command roots;
// their writes go through the transaction engine, which refuses machine-owned
// targets in a project-rooted plan, so the reverse check would only refuse
// read-only diagnostics there.
async function projectMachineOverlapError(
  route: Route,
  argv: readonly string[],
): Promise<string | null> {
  const scope = effectiveMutationScope(route, argv);
  const required = route.projectRequirement === "required";
  if (!required && scope !== "project" && scope !== "project-and-machine") {
    return null;
  }
  const projectDir = dispatcherProjectDirFrom(argv);
  const { isMachineOwnedPath, projectPathOverlapsMachineRoots } = await import(
    "./aidlc-install-paths.ts"
  );
  const overlaps = required
    ? projectPathOverlapsMachineRoots(projectDir)
    : isMachineOwnedPath(projectDir);
  return overlaps
    ? `${route.id} cannot use an AI-DLC machine install or command directory as its project directory`
    : null;
}

// The one line a person sees when they ask for AI-DLC in a folder that holds
// AI-DLC's own install (most often the home folder) or sits inside it. It
// names only the step; the troubleshooting guide says why.
function machineRootStep(argv: readonly string[]): string {
  return `AI-DLC can't run in ${dispatcherProjectDirFrom(argv)}. Start the session from your project's folder.`;
}

// AI-DLC never runs in such a folder, so a host's hooks, adapters and
// statusline stand aside there: every tool call goes on as it would with no
// AI-DLC, and the person's other work in that folder is never stopped. The
// step line is said when the person asks for AI-DLC itself (the engine
// routes). Copilot's tool guard gives no decision, so its own permission
// rules apply; Cursor's failClosed guard needs an explicit allow.
async function standAsideInMachineRoot(argv: readonly string[]): Promise<number> {
  let action: Action | null = null;
  try {
    action = resolveAction([...argv]);
  } catch {
    action = null;
  }
  if (
    action?.type === "adapter" &&
    ((action.harness === "copilot" && action.target === "guard-tool-call") ||
      (action.harness === "cursor" && action.target === "guards"))
  ) {
    // Take the payload the host is still writing, so the answer does not meet
    // a closed pipe.
    await readStdin();
    if (action.harness === "cursor") text(1, `${JSON.stringify({ permission: "allow" })}\n`);
  }
  return 0;
}

// Copilot CLI reads .claude/settings.json as its own repository settings and
// runs the hooks registered there, beside the Copilot install's own wiring
// (.github/hooks/aidlc.json), so each Claude registration would run a second
// time and record each typed line twice (#2921). Copilot marks every process
// it starts with COPILOT_CLI=1 and gives the hooks it runs from .claude
// CLAUDE_PROJECT_DIR (its shell tool gets neither that nor CLAUDECODE).
// Claude Code started from Copilot's shell sets CLAUDECODE=1 on its own hooks,
// and an adapter pins its harness before it runs a core hook as a child, so
// neither stands aside. The adapter spellings stay handleRouteOnly's.
export function copilotRunsClaudeRegistration(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.COPILOT_CLI !== "1" || !env.CLAUDE_PROJECT_DIR || env.CLAUDECODE === "1") return false;
  const pinned = env.AIDLC_HARNESS_NAME ?? "";
  if (pinned !== "" && pinned !== "claude") return false;
  try {
    const action = resolveAction([...argv]);
    return action.type === "hook" || action.type === "hook-group";
  } catch {
    return false;
  }
}

function effectiveMutationScope(
  route: Route,
  argv: readonly string[],
): MutationScope {
  const clean = withoutProjectDirFlag(argv);
  if (
    route.id === "system-lifecycle" &&
    clean[2] === "install-profile"
  ) {
    return "user-home";
  }
  return route.mutationScope;
}

async function withRoutePolicy(route: Route, argv: readonly string[], run: () => Promise<number>): Promise<number> {
  const values: Record<string, string> = {
    AIDLC_ROUTE_ID: route.id,
    AIDLC_ROUTE_NETWORK_POLICY: route.networkPolicy,
    AIDLC_ROUTE_MUTATION_SCOPE: effectiveMutationScope(route, argv),
    AIDLC_ROUTE_PROJECT_DIR: dispatcherProjectDirFrom(argv),
    AIDLC_ROUTE_OUTPUT_MODE: requestedOutputMode(argv),
  };
  const prior = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  ) as Record<string, string | undefined>;
  Object.assign(process.env, values);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// `aidlc <name>` for a command a plugin names (pluginCommandTable): the first
// word after our own launcher flags, never one of AI-DLC's own words, so core's
// routes are untouched. Every token after the name is the script's.
function pluginCommandHead(argv: readonly string[]): { at: number } | null {
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--project-dir") {
      index++;
      continue;
    }
    if (LAUNCHER_GLOBAL_FLAGS.has(token) || token === "--no-color") continue;
    return PLUGIN_COMMAND_NAME_RE.test(token) && !CORE_COMMAND_WORDS.has(token) ? { at: index } : null;
  }
  return null;
}

/**
 * Runs a plugin's command with AI-DLC's own runtime and returns its exit code;
 * says in one line that its plugin is off; or null when the word names no
 * plugin command here, which leaves the unknown-command error as it was.
 */
async function runPluginCommand(
  argv: readonly string[],
  head: { at: number } | null,
): Promise<number | null> {
  if (head === null) return null;
  const projectDir = runtimeProjectDir();
  // Loaded only here, so the dispatcher's own start keeps its import graph.
  const lib = await import("./aidlc-lib.ts");
  const { projectPluginCommands } = await import("./aidlc-plugin-commands.ts");
  const { pluginScriptLaunch } = await import("./aidlc-plugin-script.ts");
  const name = argv[head.at];
  const table = projectPluginCommands({ pluginsEnabled: lib.pluginsEnabled, validScopes: lib.validScopes });
  const row = table.commands.get(name);
  const invoke = aidlcInvocation();
  if (row === undefined) {
    const plugin = table.off.get(name);
    if (plugin === undefined) return null;
    const selected = [...(lib.pluginsSelected() ?? [])];
    const base = lib.pausedPlugins().get(plugin);
    text(
      2,
      base === undefined
        ? `aidlc: '${name}' is a command of the ${plugin} plugin, which is off in this project; ` +
          `turn it on with ${invoke} config project --plugins ${[...selected, plugin].join(",")}\n`
        : `aidlc: '${name}' is a command of the ${plugin} plugin, which is paused until ${base} is on again; ` +
          `turn ${base} on with ${invoke} config project --plugins ${[...selected, base].join(",")}\n`,
    );
    return 1;
  }
  // The script's own engine calls name their project the person's way.
  const { AIDLC_RUNTIME_PROJECT_DIR: _pinned, ...env } = process.env;
  const launch = pluginScriptLaunch({
    projectDir,
    harnessDir: runtimeHarnessDir(projectDir),
    plugin: row.plugin,
    file: row.script.slice("tools/".length),
    env,
  });
  if (!launch.ok) {
    text(
      2,
      `aidlc: ${row.plugin}'s command '${name}' cannot run: ${launch.script} ` +
        `${launch.reason === "missing" ? "is missing" : `is not inside ${launch.toolsDir}`}\n`,
    );
    return 1;
  }
  try {
    const run = Bun.spawnSync([launch.command, ...launch.args, ...argv.slice(head.at + 1)], {
      cwd: process.cwd(),
      env: launch.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return run.exitCode ?? 1;
  } catch (error) {
    text(2, `aidlc: ${row.plugin}'s command '${name}' could not start: ${errorMessage(error)}\n`);
    return 1;
  }
}

export async function main(rawArgv: string[]): Promise<void> {
  if (
    rawArgv[0] === "--internal-aidlc-record-human-turn" &&
    rawArgv.length === 2 &&
    (process.env.AIDLC_INTERNAL_HUMAN_TURN_TOKEN ?? "") !== ""
  ) {
    await import(pathToFileURL(rawArgv[1]).href);
    return;
  }
  // Canonicalized before route policy so stdin buffering, pinning, and
  // dispatch see `engine hook`, and `config set|get|list` as `engine config`.
  const argv = normalizeTopLevelConfigVerbs(canonicalizeLegacyCopilotHookArgv(rawArgv));
  process.exitCode = 0;
  bufferedStdin = null;
  const tracedHook = tracedHookRoute(argv);
  if (tracedHook !== undefined && process.env.AIDLC_HOOK_TRACE_DIR) {
    // runtimeStartedAt against this line's time shows a slow runtime start.
    hookTrace("dispatcher-start", {
      ...(tracedHook === "hook" ? { hook: argv[2] } : { adapter: argv[2], target: argv[3] }),
      runtimeStartedAt: new Date(performance.timeOrigin).toISOString(),
      platform: process.platform,
      runtime: process.versions.bun ?? process.version,
    });
    process.on("exit", (code) => hookTrace("exit", { code }));
  }
  // Before anything reads the project or pins a harness. The payload is taken
  // so Copilot does not meet a closed pipe, and nothing is said.
  if (tracedHook === "hook" && copilotRunsClaudeRegistration(argv)) {
    hookTrace("copilot-stand-aside");
    await readStdin();
    return;
  }
  configureColor(argv);
  const projectDirOption = projectDirFlag(argv.slice(0, ourFlagLimit(argv)));
  // A word that may be a plugin command: the words after it are its script's,
  // so a mistake of ours found only there is said only if it names none.
  const pluginHead = pluginCommandHead(argv);
  const scriptsProjectDirError = projectDirOption.error !== undefined && pluginHead !== null &&
    projectDirFlag(argv.slice(0, pluginHead.at)).error === undefined;
  if (projectDirOption.error && !scriptsProjectDirError) {
    process.exitCode = renderDispatcherFailure(argv, 2, projectDirOption.error);
    return;
  }
  if (argv.length === 1 && argv[0] === "--internal-metrics-send") {
    const metrics = await import("./aidlc-metrics.ts");
    await metrics.sendMetricFromStdin();
    return;
  }
  const commandHelp = commandHelpRequest(argv);
  if (commandHelp) {
    text(1, renderCommandHelp(commandHelp));
    return;
  }
  // `aidlc system rollback --help` and the other lifecycle verbs under
  // `system`: the lifecycle tool takes --help as one more word, so the verb's
  // usage is printed here and nothing runs.
  const lifecycleHelp = lifecycleVerb(argv);
  if (lifecycleHelp?.args.some((token) => token === "--help" || token === "-h")) {
    text(1, `usage: ${lifecycleHelp.usage}\n`);
    return;
  }
  const route = routePolicyFor(argv);
  if (route) await pinEnclosingProject(route, argv);
  if (route) {
    const error = basicPolicyError(route, argv);
    if (error) {
      process.exitCode = renderDispatcherFailure(argv, 2, error);
      return;
    }
  }
  const grammarError = await publicCommandGrammarError(route, argv);
  if (grammarError) {
    process.exitCode = renderPublicGrammarFailure(argv, grammarError);
    return;
  }
  if (route) {
    const overlapError = await projectMachineOverlapError(route, argv);
    if (overlapError) {
      process.exitCode =
        route.routeOnly === "hook" || route.routeOnly === "statusline" || route.routeOnly === "adapter"
          ? await standAsideInMachineRoot(argv)
          : renderDispatcherFailure(argv, 1, route.namespace === "engine" ? machineRootStep(argv) : overlapError);
      return;
    }
  }
  // Only the words before a plugin command name the project, so a
  // --project-dir of the script's own never picks it, here or in the harness
  // discovery just below.
  if (!route && pluginHead !== null) {
    process.env.AIDLC_RUNTIME_PROJECT_DIR = runtimeProjectDirFrom(argv.slice(0, pluginHead.at));
  }
  if (isCompiledExecutable()) {
    // Compiled, no explicit harness: discover the project install from its
    // shipped stamp/harness metadata. Module-relative derivation cannot work
    // from $bunfs, and embedded data may be Claude-flavoured. Every delegate
    // and sibling tool reads these envs, so pin both identifiers once here,
    // before lazy delegate imports, so same-directory harnesses retain
    // identity. With several installed, the one whose tool runs this command,
    // else the first one as a guess. Falls back to .claude when no install is
    // present. A working directory that cannot be read pins neither: commands
    // that need no harness (such as version and the installer's own check)
    // still run, and a command that needs one reports the error when it
    // resolves its harness.
    if (!process.env.AIDLC_HARNESS_DIR) {
      const discovered = discoverableRuntimeHarness();
      if (discovered) pinRuntimeHarness(discovered.harnessDir, discovered.guessed);
    }
    if (process.env.AIDLC_HARNESS_DIR && !process.env.AIDLC_HARNESS_NAME) {
      process.env.AIDLC_HARNESS_NAME = runtimeHarnessName();
    }
  }
  if (
    process.platform === "win32" &&
    !["doctor", "--doctor", "uninstall"].includes(argv[0] ?? "")
  ) {
    try {
      const {
        describeWindowsUninstallFailure,
        recoverWindowsUninstallContinuations,
        windowsUninstallStillFinishingLine,
      } = await import("./aidlc-windows-uninstall.ts");
      // A failed continuation does not block other commands: the fence still
      // stops machine mutation, and `aidlc uninstall` retries it explicitly.
      // A reinstall retries it too, since the failed cleanup may have removed
      // the command that would otherwise run that retry.
      const reinstalling = argv[0] === "system" && argv[1] === "lifecycle" &&
        argv[2] === "install-apply";
      const recovery = recoverWindowsUninstallContinuations(undefined, { retryFailed: reinstalling });
      if (recovery.resumed > 0 || recovery.running > 0) {
        process.exitCode = renderDispatcherFailure(
          argv,
          3,
          recovery.resumed > 0
            ? `resumed ${recovery.resumed} pending Windows uninstall continuation(s); this command was not run${
              recovery.retriedFailures.length > 0
                ? ` (last attempt ${recovery.retriedFailures.map(describeWindowsUninstallFailure).join("; ")})`
                : ""
            }`
            : windowsUninstallStillFinishingLine(recovery.finishesAt, Date.now(), reinstalling ? "install" : "other"),
        );
        return;
      }
    } catch (error) {
      process.exitCode = renderDispatcherFailure(
        argv,
        1,
        `Windows uninstall recovery failed: ${errorMessage(error)}`,
        "aidlc doctor",
      );
      return;
    }
  }
  if (
    process.platform === "win32" &&
    isCompiledExecutable() &&
    !["doctor", "--doctor", "uninstall"].includes(argv[0] ?? "")
  ) {
    // Every previous launcher helper forwards @args and the current one does
    // not, so a current helper costs one read. A binary that is not the active
    // release (a pinned project's) may also have to give an older active
    // release back the helper it needs, so it reads which release is active.
    try {
      const installRoot = dirname(dirname(dirname(process.execPath)));
      const helper = join(installRoot, "aidlc-shim.ps1");
      const otherActive = (): boolean => {
        try {
          return readFileSync(join(installRoot, "active-version"), "utf-8").trim() !==
            basename(dirname(process.execPath));
        } catch {
          return false;
        }
      };
      if (readFileSync(helper, "utf-8").includes("& $executable @args") || otherActive()) {
        const { replacePreviousWindowsShimHelper } = await import("./aidlc-lifecycle.ts");
        replacePreviousWindowsShimHelper();
      }
      // An activation run by a release from before bin\aidlc.exe left none, or
      // left the Git Bash launcher beside it; this release catches up once.
      const { binRoot } = await import("./aidlc-install-paths.ts");
      if (!existsSync(join(binRoot(), "aidlc.exe")) || existsSync(join(binRoot(), "aidlc"))) {
        const { catchUpWindowsExeCommand } = await import("./aidlc-lifecycle.ts");
        catchUpWindowsExeCommand();
      }
    } catch {
      // A binary run from outside an install has no helper to replace.
    }
  }
  if (
    route?.routeOnly === "hook" ||
    route?.routeOnly === "statusline" ||
    (route?.routeOnly === "adapter" && !kasAdapterInvocation(argv))
  ) {
    if (tracedHook !== undefined) hookTrace("stdin-begin");
    const input = await readStdin();
    if (tracedHook !== undefined) hookTrace("stdin-end", { bytes: Buffer.byteLength(input, "utf8") });
  }
  if (
    route?.id === "top-config" &&
    process.env.AIDLC_TEST_CONFIG_TTY === "1" &&
    !process.stdin.isTTY
  ) {
    process.env.AIDLC_TEST_CONFIG_INPUT = await readStdin();
  }
  const pinnedCode = await dispatchPinnedVersion(argv, bufferedStdin, route?.routeOnly === "hook");
  if (pinnedCode !== null) {
    process.exitCode = pinnedCode;
    return;
  }
  const skewCode = refuseUnpinnedMajorSkew(argv);
  if (skewCode !== null) {
    process.exitCode = skewCode;
    return;
  }
  if (route) {
    const error = projectPolicyError(route, argv);
    if (error) {
      process.exitCode = renderDispatcherFailure(argv, 1, error);
      return;
    }
  } else {
    const pluginCode = await runPluginCommand(argv, pluginHead);
    if (pluginCode !== null) {
      process.exitCode = pluginCode;
      return;
    }
    if (scriptsProjectDirError && projectDirOption.error) {
      process.exitCode = renderDispatcherFailure(argv, 2, projectDirOption.error);
      return;
    }
  }
  const action = resolveAction(argv);
  if (
    (action.type === "error" || action.type === "stub") &&
    requestedOutputMode(argv) !== "human"
  ) {
    process.exitCode = renderDispatcherFailure(argv, action.code, action.message);
    return;
  }
  const code = route
    ? await withRoutePolicy(route, argv, () => execute(action))
    : await execute(action);
  process.exitCode = code;
}

if (import.meta.main) {
  // The bin copy on Windows, the one binary with aidlc.cmd beside it, hands the
  // command to the active release instead of running it. Loaded only there, so
  // the dispatcher's front gate and the lean projections keep their import graph.
  if (process.platform === "win32" && existsSync(join(dirname(process.execPath), "aidlc.cmd"))) {
    import("./aidlc-native-launcher.ts")
      .then((m) => m.startNativeLauncher(), () => false)
      .then((launched) => {
        if (!launched) startDispatcher();
      });
  } else {
    startDispatcher();
  }
}

function startDispatcher(): void {
  // Kiro IDE's terminal in Command Prompt, or where Kiro's shell integration
  // did not load: the tool runs itself as a child behind a pointer line
  // (commandPromptReplyTee); in Command Prompt it also notes at exit a reply
  // Kiro dropped and rejoins the quote pair cmd.exe left on the words. Loaded only
  // in Kiro's terminal, so the dispatcher's front gate and the lean projections
  // keep their import graph.
  if (process.env.TERM_PROGRAM === "kiro" && (process.platform === "win32" || process.env.AIDLC_TEST_KIRO_IDE_SETTINGS)) {
    import("./aidlc-kiro-ide-terminal.ts")
      .then(async (m) => {
        if (await m.commandPromptReplyTee()) return;
        m.noteSlowReplyAtExit();
        run(m.rejoinCommandPromptQuotes(process.argv.slice(2)));
      })
      .catch(() => run(process.argv.slice(2)));
  } else {
    run(process.argv.slice(2));
  }
}

// Copilot CLI's `.aidlc/bin/aidlc-engine` runs only the words AI-DLC's Copilot
// hooks vouched for (aidlc-launcher-voucher.ts); anything else is refused with
// the plain command, which Copilot then asks about. Loaded only from the launcher.
async function launcherGate(args: string[]): Promise<boolean> {
  const launcher = process.env.AIDLC_ENGINE_LAUNCHER;
  if (launcher === undefined) return true;
  delete process.env.AIDLC_ENGINE_LAUNCHER;
  const voucher = await import("./aidlc-launcher-voucher.ts");
  if (voucher.spendLauncherVoucher(launcher, args)) return true;
  const { aidlcInvocation, quoteCommandArgument } = await import("./aidlc-runtime-paths.ts");
  const words = args.map((word) => quoteCommandArgument(word, "posix"));
  process.stderr.write(`${voucher.LAUNCHER_PATH} runs only the commands AI-DLC's Copilot hooks pass to it, so this did not run. Run \`${[aidlcInvocation(), ...words].join(" ")}\` instead.\n`);
  process.exitCode = 1;
  return false;
}

function run(args: string[]): void {
  // Keep pending stdin and async dispatch alive, while leaving this module
  // synchronous to import (completions imports its route table during dispatch).
  const keepAlive = setInterval(() => {}, 1_000);
  void launcherGate(args).then((go) => go ? main(args) : undefined).catch((error) => {
    // Recorded before the message is rendered, so a failing stderr write
    // still leaves the reason in the trace. Only hook routes are traced.
    if (tracedHookRoute(canonicalizeLegacyCopilotHookArgv(process.argv.slice(2))) !== undefined) {
      hookTrace("dispatcher-error", { message: errorMessage(error) });
    }
    process.exitCode = renderDispatcherFailure(
      process.argv.slice(2),
      1,
      errorMessage(error),
    );
  }).finally(() => clearInterval(keepAlive));
}
