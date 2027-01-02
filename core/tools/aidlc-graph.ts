// Stage-graph library + CLI. Exports the 8-function API consumed by
// the doctor collector (see aidlc-utility.ts collectDoctorReport) and the
// runtime resolution layer (lib.ts's nextInScopeStage,
// firstInScopeStageOfPhase, stagesInScope delegate here via lazy
// require).
//
// Architectural model (see docs/reference/15-stage-definition.md):
//   - The graph is structural truth: 31 stage definitions + every
//     requires_stage / produces / consumes edge they declare = the
//     complete DAG. Compiled from YAML into stage-graph.json.
//   - A scope is a sub-DAG: scope-mapping.json's EXECUTE slice +
//     whichever requires_stage edges exist among those nodes.
//   - The serial runtime linearizes each sub-DAG to run order for
//     iteration: numeric order, with each phase's per-Unit stages as one
//     block (stageRouteOrder). Compile writes stage-graph.json in that
//     order, and every runtime walk reads the file in it. Run order is a
//     valid topological sort of the full graph (proven by t65 assertion 17;
//     protected by compile's edge-local and run-order checks below). The
//     future worktree scheduler will consume the sub-DAG structure directly
//     for parallel Bolts.
//   - topoSort and findCycles exist in the library for analysis
//     (doctor consumes them) and for future scheduling; they do not
//     gate runtime iteration today.
//
// Compile is the YAML -> JSON transform. In an installed runtime it preserves
// number + name from the existing stage-graph.json so composed plugin rows stay
// pinned. A clean source package has no existing graph: core numbers derive
// from requires_stage order, and display names come from authored `name:`
// overrides or title-cased slugs. Numbers are ALWAYS assigned by the engine,
// never claimed by authors — a plugin's authored `number:` is a
// relative-ordering hint among its own new stages, its absolute value never
// used, so uncoordinated plugins cannot collide.
//
// A NEW stage slug (a .md on disk with no row in stage-graph.json yet) is
// seeded on compile rather than rejected: each phase's batch of new
// stages is ordered by its own requires_stage edges (Kahn's algorithm;
// ties among independent stages break by the authored `number:` hint,
// then slug), then assigned next-free contiguous indices
// (`<PHASES.indexOf(phase)>.<maxIndexInPhase + 1>` onward); name comes
// from authored `name:`, defaulting to the title-cased slug. Both are
// written into the regenerated JSON. Installed compiles then preserve those
// pinned rows. A core author who needs a hand-tuned display name writes `name:`
// in stage frontmatter. (Seeding only ever ADDS rows, it never renumbers a
// stage that already has a row, so an in-flight workflow's slug-keyed state is
// safe.)
//
// See docs/reference/16-artifact-vocabulary.md for artifact naming.

import { constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  aidlcToolInvocation,
  refuseLinkOnTheWay,
  resolveDistributionPath,
  resolveHarnessPath,
  runtimeProjectDir,
} from "./aidlc-runtime-paths.ts";
import { TEAM_MEMORY_FILES } from "./aidlc-distribution.ts";
import {
  agentFileText,
  _resetAgentsForTests,
  _resetHarnessDataForTests,
  _resetScopeMappingForTests,
  _resetStageGraphForTests,
  anyIntentRecordExists,
  auditLockOwnedByProcess,
  type AgentMetadata,
  CEREMONY_ENV,
  CEREMONY_KEYS,
  type CeremonyKey,
  type CeremonySetting,
  composerProposalPath,
  errorMessage,
  frontmatterBlock,
  recordFileTargetOrThrow,
  refuseEngineObserverWrite,
  removeRecordFileNoFollow,
  gridCostSummary,
  loadAgents,
  loadScopeMapping,
  loadScopeMetadata,
  planWithChanges,
  loadScopeMetadataAll,
  harnessDir,
  PHASES,
  type Phase,
  loadStageGraph,
  loadStageGraphAll,
  pluginsEnabled,
  type ScopeCostSummary,
  mustGet,
  mustPop,
  mustShift,
  parseStageFrontmatter,
  planFilePath,
  planChangesBetween,
  type PlanChanges,
  GUARD_POLICY_VALUES,
  type GuardPolicy,
  guardPolicyAtLeast,
  guardPolicyMemoryStrictRefusal,
  isPerUnitStage,
  memoryGuardPolicyDeclarations,
  noteGuardPolicyRename,
  parseGuardPolicy,
  resolveProjectDir,
  resolveProjectFlag,
  resolveWorkflowSelection,
  REVIEW_CLASSES,
  type ReviewClass,
  scalarField,
  type ScopeDefinition,
  scopeGuardPolicyDefault,
  scopeSettingsOffList,
  type StageEntry,
  stageEnabledBySelection,
  toPosix,
  validScopes,
  isScopeName,
  SCOPE_NAME_RULE,
  withAuditLock,
  writeFileAtomic,
  writeRecordFileNoFollow,
  effectivePlanAction,
  escapeRegex,
  getField,
  parseCheckboxes,
} from "./aidlc-lib.ts";
import {
  parseRuleFrontmatter,
  type RuleFrontmatter,
  validateRuleFrontmatter,
} from "./aidlc-rule-schema.ts";
import { isMarkerArtifact, scopeGridStages } from "./aidlc-artifact-vocabulary.ts";
import { PLUGIN_RULES_OPENING } from "./aidlc-plugin-rules.ts";
import {
  parseSensorManifest,
  type SensorManifest,
  validateSensorManifest,
} from "./aidlc-sensor-schema.ts";
import {
  ARS_COMPONENT_KEYS,
  ARS_COST_MAX,
  ARS_COST_MIN,
  ARS_PROJECT_TYPE_KEYS,
  ARS_ROLES,
  type ArsComponentKey,
  type ArsProjectTypeKey,
  type StageArsPrior,
  type StageFrontmatter,
  validateStageFrontmatter,
} from "./aidlc-stage-schema.ts";
import { requestTypedProjectType } from "./aidlc-question-store.ts";

// --- Types ---

export interface Consume {
  artifact: string;
  required: boolean;
  conditional_on?: "brownfield" | "greenfield";
}

// Per-rule resolution row baked into each stage's rules_in_context.
// Shape is intentionally minimal — `{path, scope}` only. The strict-additive
// runtime model carries no `enforcement` field: every applicable rule is
// concatenated and ALL apply at runtime; conflicts are rejected at
// admission gates (practices-discovery, memory gate) before they reach
// the resolver, not by runtime drop logic.
export interface RuleResolution {
  path: string;
  scope: "org" | "team" | "project" | "phase";
}

// Per-sensor resolution row baked into each stage's sensors_applicable.
// Pull authoring: the stage's frontmatter `sensors: [<id>]` declares the
// import; the resolver looks the manifest up by id and copies its
// dispatch policy and capability metadata verbatim. matches is omitted when
// the manifest declares no path filter. Runtime dispatchers read this
// snapshotted binding off the graph node — never re-open the manifest.
export interface SensorResolution {
  id: string;
  path: string;
  fire_on: "write" | "gate";
  default_severity: "advisory" | "blocking";
  category?: string;
  matches?: string;
}

// Authoritative graph stage shape — fully-populated, no optionals
// except for genuinely-optional-per-spec fields (condition, for_each).
// StageEntry in lib.ts carries the same fields as optional so existing
// runtime callers stay source-compatible without caring about the
// extended shape.
export interface GraphStage extends StageEntry {
  plugin?: string;
  enabled?: false;
  condition?: string;
  produces: string[];
  // optional_produces - artifacts the stage MAY write per unit (marked
  // CONDITIONAL in the stage body). Genuinely optional per spec, like
  // for_each: only annotated stages carry it. Exempt from the per-unit
  // coverage check in aidlc-orchestrate.ts unitCovered, but still resolved
  // into the run-stage directive's produces paths and unioned into the
  // artifact registry / producersOf lookups.
  optional_produces?: string[];
  // produces_kinds - per-kind applicability map (artifact name to unit kinds).
  // Lives on stage YAML, round-trips through parse/emit, and compiles into
  // stage-graph.json. The engine's produces filter reads it to prune the
  // per-unit construction matrix; an unlisted artifact applies to all kinds.
  produces_kinds?: Record<string, string[]>;
  consumes: Consume[];
  // cites - the consumes the stage marks `cited: true`: its deliverables cite
  // them whenever they exist, and the upstream-coverage check reads them beside
  // the required ones. Listed here, not in consumes, so marking one changes no
  // finished stage's validity record.
  cites?: string[];
  requires_stage: string[];
  // sensors is the stage-side pull import — a list of sensor manifest
  // ids. Optional because most stages declare empty (initialization) or
  // some subset; the resolver treats absent and `[]` identically. Lives
  // on stage YAML and round-trips through parse/emit; sensors_applicable
  // is the resolved view.
  sensors?: string[];
  // scopes is the stage-side scope-membership list — the transpose of the
  // legacy scope-mapping.json EXECUTE/SKIP matrix onto stages. A scope name
  // present here marks this stage EXECUTE under that scope. Optional because
  // a fixture stage may declare none; resolver treats absent and `[]`
  // identically. Lives on stage YAML, round-trips through parse/emit, and is
  // transposed into the compiled grid (scope-grid.json) at compile time.
  scopes?: string[];
  // ars is the stage-authored composer screening prior (targets + cost,
  // optional role/project_types) - the frontmatter twin of one
  // tools/data/ars-priors.json entry, for stages that file does not name
  // (plugin stages). Optional; core stages never carry it. Lives on stage
  // YAML, round-trips through parse/emit, and compiles into stage-graph.json
  // verbatim; computeArs reads it when the priors file has no entry.
  ars?: StageArsPrior;
  inputs: string;
  outputs: string;
  for_each?: string;
  // rules_in_context is REQUIRED — never undefined. The resolver always
  // assigns an array (org+team+project minimum on populated workspaces;
  // [] only when .claude/rules/ is empty). Lives only on the in-memory
  // GraphStage and the compiled stage-graph.json — NOT on stage YAML.
  // (validateStageFrontmatter at aidlc-stage-schema.ts rejects unknown
  // stage YAML keys; introducing rules_in_context to stage frontmatter
  // would trip that guard.)
  rules_in_context: RuleResolution[];
  // sensors_applicable is REQUIRED — assigned [] when stage.sensors is
  // absent/empty. Same compile-baked discipline as rules_in_context.
  sensors_applicable: SensorResolution[];
  // reviewer — the agent to invoke as a quality gate after the stage body.
  // Absent when no review step is configured. Parsed from stage frontmatter
  // `reviewer:` field and carried through to the run-stage directive.
  reviewer?: string;
  // Required Markdown output that owns the appended reviewer section.
  review_artifact?: string;
  // reviewer_max_iterations — review cycle cap before escalating to human.
  // Defaults to 2 when reviewer is present.
  reviewer_max_iterations?: number;
  // review_class — how the review runs: "adversarial" (refute + fix loop up
  // to the cap, §12a classic) or "advisory" (single pass, findings quoted at
  // the human gate, no fix loop). Defaults to "adversarial" when a reviewer
  // is present (the pre-class behavior). Absent when no reviewer. The
  // EFFECTIVE class at runtime may be lowered by the scope's review_cap or a
  // run override — resolveReviewClass in aidlc-lib.ts owns that resolution.
  review_class?: "adversarial" | "advisory";
  // Deterministic pre-generation consolidated-summary checkpoint policy.
  summary_confirmation?: "required" | "if-present";
}

/** A stage a custom plan skips and the stages it keeps that use what it makes (none when no kept stage does). */
export interface SkippedInput {
  stage: string;
  used_by: string[];
}

export interface ScopeValidation {
  valid: boolean;
  errors: string[];
  advisories: string[];
  // The deterministic ceremony count of the validated grid (stage/gate/per-unit
  // counts). The composer copies this into its proposal verbatim so the gate the
  // human sees leads with numbers the validator computed, not an LLM recount.
  // A passing --custom run adds skipped_inputs when the plan drops a stage from
  // its base or leaves a kept stage without what it uses, and skipped_note, the
  // one line the offer says for them (skippedNote), so the words are the tool's
  // on every harness. A passing --matched or --custom run adds depth, the
  // depth the plan's work is created at unless the person named one
  // (composedPlanDepth), which the offer's plan line names.
  summary?: ScopeCostSummary & { skipped_inputs?: SkippedInput[]; skipped_note?: string; depth?: CreationDepth };
  // Graph/plugin-authored stock scopes ranked by grid distance from the
  // validated proposal; composer-authored entries are excluded. A front/report
  // matched-vs-custom verdict routes on nearest_stock[0].diff (match when <= 2
  // and depth is compatible), so the routing is the final validator's number,
  // not an LLM recount or the earlier mechanical screen. In-flight treats the
  // ranking as advisory and preserves the running plan.
  nearest_stock?: Array<{ scope: string; diff: number; differs: string[] }>;
  // The Guard Policy value the proposal carried (`--guard-policy` or the
  // proposal's `guardPolicy` member; retired spellings `--change-control` and
  // `changeControl`), echoed once validated so the gate row the human sees is
  // the validator's word. `change_control` is the retired echo, kept for one
  // release beside the new name.
  guard_policy?: GuardPolicy;
  change_control?: GuardPolicy;
  // The scope settings the proposal carried (a `scopeSettings` member beside
  // `stages`), echoed once validated so the gate row and the custom scope file
  // use the validator's values. When present, `summary.off` names what they
  // switch off.
  scope_settings?: ScopeSettings;
  // The routing a front/report proposal named (`--matched <stock>` or
  // `--custom`), echoed once it passes so the composer copies its mode and
  // scope name from the validator.
  routing?: "matched" | "custom";
  matched_scope?: string;
  // The per-work settings a passing proposal changes from the stock scope it
  // runs on (its matched scope, or a custom plan's base), as typed values the
  // conductor turns into creation flags; empty when it keeps the stock values.
  creation_settings?: SettingsChanges;
  // A passing custom plan runs on this stock scope with these stage changes,
  // applied at creation for this piece of work (no scope file is written unless
  // the person saves the plan).
  base_scope?: string;
  plan_changes?: PlanChanges;
  // The depth a custom plan runs at, when it differs from its base scope's:
  // the conductor passes it as --depth at creation.
  creation_depth?: "minimal" | "standard" | "comprehensive";
  // The Guard Policy and settings a custom plan starts from, echoed on every
  // run that is not --matched so the composer copies them before it routes.
  // Absent when the classic scope is not enabled here.
  custom_start?: { guard_policy: GuardPolicy; scope_settings: ScopeSettings };
  // The depth, Guard Policy and settings of the stock scope a matched plan
  // carries (the one --matched names, else nearest_stock[0]), echoed on every
  // run so the composer copies them, and checks the depth, instead of finding
  // that scope's file: no other echo carries a stock scope's depth or settings.
  matched_start?: MatchedPlanStart;
}

export type MatchedPlanStart = {
  scope: string;
  depth?: "minimal" | "standard" | "comprehensive";
  guard_policy: GuardPolicy;
  scope_settings: ScopeSettings;
};

// The scope-file settings a composer proposal carries beside its grid. The keys
// are the scope frontmatter spellings, so the approved values are copied into
// the custom scope file unchanged.
export const SCOPE_SETTING_KEYS = [...CEREMONY_KEYS, "review_cap"] as const;
export type ScopeSettings = Record<CeremonyKey, CeremonySetting> & { review_cap: ReviewClass };
// Per-work setting changes as typed values: each key maps to one fixed flag
// (`--sensors`, `--learnings`, `--summary-confirmation`, `--plan-approval`,
// `--review`), so no command text ever travels between the composer and the
// conductor.
export type SettingsChanges = Partial<Record<CeremonyKey, CeremonySetting> & { review: ReviewClass }>;

// --- Module-local state ---

const __FILE_DIR = dirname(fileURLToPath(import.meta.url));

function resolveDataDir(): string {
  return resolveHarnessPath(["tools", "data"]);
}

function mutableDataDir(projectDir: string): string {
  return resolveHarnessPath(["tools", "data"], { mutable: true, projectDir });
}

function requireInstalledHarness(projectDir: string): void {
  const installedLib = resolveHarnessPath(
    ["tools", "aidlc-lib.ts"],
    { mutable: true, projectDir },
  );
  if (!existsSync(installedLib)) {
    throw new Error(
      `compile requires an installed project harness at ${dirname(dirname(installedLib))}`,
    );
  }
}

/** Resolve the stages directory. AIDLC_STAGES_DIR env-var seam mirrors
 *  AIDLC_RULES_DIR + AIDLC_SENSORS_DIR so t89's fixture-driven import
 *  tests can isolate from the real stages tree (e.g., zero-sensors
 *  scenarios where no stage may declare any imports). Evaluated at call
 *  time. */
function stagesDir(): string {
  return process.env.AIDLC_STAGES_DIR
    ?? resolveHarnessPath(["aidlc-common", "stages"]);
}

/** Resolve the stage-graph.json path. Mirrors lib.ts:loadStageGraph()'s
 *  AIDLC_STAGE_GRAPH env-var seam so tests can point both
 *  loader and compile-check at a temp file. Evaluated at call time so tests
 *  that set/unset the env mid-process see the change. */
function stageGraphPath(): string {
  return process.env.AIDLC_STAGE_GRAPH ?? join(resolveDataDir(), "stage-graph.json");
}

function mutableStageGraphPath(projectDir: string): string {
  return process.env.AIDLC_STAGE_GRAPH
    ?? join(mutableDataDir(projectDir), "stage-graph.json");
}

// The relocated method ("memory") is harness-neutral and lives at the
// WORKSPACE ROOT under aidlc/spaces/<space>/memory/, NOT inside the harness
// dir — one hand-editable copy, read by every harness via its own native
// include (Claude @-stub, Kiro resources glob, Codex AGENTS.md/@-mention).
// `default` is the always-present space and the zero-cursor fallback.
//
// Two resolution families share these segments:
//   • The COMPILE/DISPLAY family — rulesDir()/memoryDisplayPath() — stays pinned
//     to `default`. rules_in_context is frozen into stage-graph.json at PACKAGE
//     time (compileStageGraph) pointed at default; it is a list of display PATHS,
//     not rule content, so it is correct to ship default-pinned and is never
//     re-resolved at runtime. AIDLC_RULES_DIR still overrides rulesDir() outright.
//   • The PROJECT family — memoryDirFor()/memoryTemplatesDir() — FOLLOWS the
//     active-space cursor. These feed the learnings/practices WRITERS and the
//     templates sensor — the load-bearing channel for a non-default space — so a
//     learning promoted while active-space=teamB lands under teamB/memory, and
//     the templates sensor reads teamB's templates. A cursorless resolve still
//     yields `default` (activeSpace() falls back to DEFAULT_SPACE).
const MEMORY_SPACE = "default";
const MEMORY_SEGMENTS = ["aidlc", "spaces", MEMORY_SPACE, "memory"] as const;

/** Method ("memory") path segments for an explicit space — the active-space
 *  analog of the default-pinned MEMORY_SEGMENTS. Keeps the `aidlc/spaces/<space>/
 *  memory` shape in one place so the project-family resolvers can never drift
 *  from the compile/display family's layout. */
function memorySegmentsForSpace(space: string): string[] {
  return ["aidlc", "spaces", space, "memory"];
}

/** Resolve the method ("memory") directory — the single source of truth for
 *  the layered practices (org/team/project + phases/). AIDLC_RULES_DIR env-var
 *  seam mirrors AIDLC_STAGE_GRAPH so t88's fixture-driven inheritance tests can
 *  isolate from the real tree. Evaluated at call time. Ladder: env seam →
 *  project-dir workspace root → this tool's location (<ws>/<harness>/tools/ →
 *  up two to the workspace root; module-relative, so a dev checkout or an
 *  installed tree resolves without env) → the executable's packaged
 *  distribution (compiled binary outside any install). */
function rulesDir(): string {
  if (process.env.AIDLC_RULES_DIR) return process.env.AIDLC_RULES_DIR;
  const projectRules = join(runtimeProjectDir(), ...MEMORY_SEGMENTS);
  if (existsSync(projectRules)) return projectRules;
  const moduleRules = join(__FILE_DIR, "..", "..", ...MEMORY_SEGMENTS);
  if (existsSync(moduleRules)) return moduleRules;
  return resolveDistributionPath(MEMORY_SEGMENTS);
}

/** The harness-neutral DISPLAY path baked into each RuleResolution — the
 *  workspace-relative location of a method file (e.g. "aidlc/spaces/default/
 *  memory/org.md"). Replaces the old per-harness "<harness>/<rulesSubdir>/<f>"
 *  display form: the method now lives at the neutral aidlc/ roof, identical on
 *  every harness, so the baked path is harness-neutral too. `rel` is the file's
 *  sub-path under memory/ (e.g. "org.md" or "phases/construction.md"). */
function memoryDisplayPath(rel: string): string {
  return toPosix(join(...MEMORY_SEGMENTS, rel));
}

/** The method ("memory") directory under a given workspace root:
 *  `<projectDir>/aidlc/spaces/<space>/memory`. FOLLOWS the active-space cursor —
 *  `space` defaults to `activeSpace(projectDir)` (which itself falls back to
 *  `default` when no cursor is set), mirroring the `space?`/`?? activeSpace`
 *  shape of codekbDir()/knowledgeDir() in aidlc-lib.ts and intentsDir() in aidlc-locks.ts. So the
 *  learnings/practices writers that resolve through here land under the active
 *  space, while a cursorless resolve still yields `default`. The path layout
 *  stays byte-aligned with the packager's emit and the native includes via
 *  `memorySegmentsForSpace`. (The TPL templates dir is this + "templates"; see
 *  `memoryTemplatesDir`.) */
export function memoryDirFor(projectDir: string, space?: string): string {
  const resolvedSpace =
    space ?? resolveWorkflowSelection(projectDir).space;
  return join(projectDir, ...memorySegmentsForSpace(resolvedSpace));
}

/** The file a rule the person keeps is written to, relative to the project in
 *  posix form: the space's `project.md` or `team.md`, the learning loop's two
 *  scopes (practiceFilePath, aidlc-learnings.ts, writes the same files). A
 *  claimed Unit's candidate carries it like the Unit's source
 *  (candidateBoundary, aidlc-unit.ts). */
export const KEPT_RULE_SCOPES = ["project", "team"] as const;
export function keptRuleFile(space: string, scope: (typeof KEPT_RULE_SCOPES)[number]): string {
  return [...memorySegmentsForSpace(space), `${scope}.md`].join("/");
}

/** The TPL template-override source-of-truth dir for a workspace:
 *  `<projectDir>/aidlc/spaces/<space>/memory/templates` — where SEED ships the
 *  `templates/` floor and a team drops `<artifact>.md` overrides. Used by the
 *  `required-sections` sensor dispatcher as the default `--templates-dir`. Like
 *  `memoryDirFor`, FOLLOWS the active-space cursor (defaults to
 *  `activeSpace(projectDir)`, cursorless → `default`) so a team in space teamB
 *  gets teamB's templates. Kept here (not hardcoded in the dispatcher) so it
 *  stays byte-aligned with where the packager emits and the resolver reads. */
export function memoryTemplatesDir(projectDir: string, space?: string): string {
  const resolvedSpace =
    space ?? resolveWorkflowSelection(projectDir).space;
  return join(projectDir, ...memorySegmentsForSpace(resolvedSpace), "templates");
}

/** The FRAMEWORK-DEFAULT templates dir — the read-only, engine-shipped middle
 *  tier of the templates resolution order (team override, then framework
 *  default, then no heading required). Ships at
 *  `<harness>/tools/data/templates/` beside the
 *  compiled data, resolved relative to THIS tool's location (like DATA_DIR), so
 *  it is harness-correct and space-INDEPENDENT (a framework default is the same
 *  for every space — it's the baseline a team optionally overrides per-space via
 *  `memoryTemplatesDir`). The framework ships zero default files at GA, so this
 *  dir resolves but holds only a marker → the sensor's middle branch misses and
 *  no heading is required. AIDLC_FRAMEWORK_TEMPLATES_DIR is a test/relocation
 *  seam mirroring AIDLC_TEMPLATES_DIR. */
export function frameworkTemplatesDir(): string {
  return process.env.AIDLC_FRAMEWORK_TEMPLATES_DIR ?? join(resolveDataDir(), "templates");
}

/** Engine-only-install self-heal: the ENGINE-BUNDLED method ("memory") seed — the
 *  core/memory/ tree copied INSIDE the engine at <harness>/tools/data/memory-seed/
 *  by the packager (mirrors frameworkTemplatesDir's tools/data/templates). It
 *  exists so an ENGINE-ONLY install (a user who copies only the harness engine
 *  dir, NOT the sibling aidlc/ workspace shell) can self-heal: the first /aidlc
 *  copies this OUT to aidlc/spaces/default/memory/ via ensureWorkspaceDirs IF that
 *  default tree is absent. Resolved relative to THIS tool's location (DATA_DIR),
 *  like frameworkTemplatesDir, so it is harness-correct on every harness.
 *  AIDLC_MEMORY_SEED_DIR is a test/relocation seam mirroring AIDLC_FRAMEWORK_TEMPLATES_DIR. */
export function frameworkMemorySeedDir(): string {
  return process.env.AIDLC_MEMORY_SEED_DIR ?? join(resolveDataDir(), "memory-seed");
}

/** The framework's phase rule files (the seed's phases/), copied into a space's
 *  memory wherever it has no file of that name, never over one the team wrote.
 *  `space create` gives a new space all of them, and the engine gives them to a
 *  space made before they shipped when a stage needs one (restoreSpacePhaseRules
 *  in aidlc-steering.ts). Returns the names it wrote. */
export function copyFrameworkPhaseRules(memoryDir: string): string[] {
  const seed = join(frameworkMemorySeedDir(), "phases");
  if (!existsSync(seed)) return [];
  const phases = join(memoryDir, "phases");
  mkdirSync(phases, { recursive: true });
  const written: string[] = [];
  for (const entry of readdirSync(seed, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try {
      copyFileSync(join(seed, entry.name), join(phases, entry.name), fsConstants.COPYFILE_EXCL);
      written.push(entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return written.sort();
}

/** Resolve the sensors directory. AIDLC_SENSORS_DIR env-var seam mirrors
 *  AIDLC_RULES_DIR so t89's fixture-driven import tests can isolate from
 *  the real .claude/sensors/ tree. Evaluated at call time. */
function sensorsDir(): string {
  return process.env.AIDLC_SENSORS_DIR ?? resolveHarnessPath(["sensors"]);
}

/** Resolve the compiled scope-grid.json path. Mirrors stageGraphPath()'s
 *  AIDLC_STAGE_GRAPH seam: AIDLC_SCOPE_GRID lets the parity/transpose tests
 *  point `compile --check` at a tempfile without touching the real grid.
 *  Evaluated at call time so tests that set/unset mid-process see it. */
function scopeGridPath(): string {
  return process.env.AIDLC_SCOPE_GRID ?? join(resolveDataDir(), "scope-grid.json");
}

function mutableScopeGridPath(projectDir: string): string {
  return process.env.AIDLC_SCOPE_GRID
    ?? join(mutableDataDir(projectDir), "scope-grid.json");
}

// --- Composed-scope records (the durable, harness-neutral source) ---

// `aidlc/scopes/` — the shared, tool-neutral home for COMPOSER-AUTHORED scopes.
// A stock scope belongs in the harness tree because it IS engine surface,
// regenerated from core/ on every build. A composed scope has no producer in
// core/: it is authored by a `/aidlc compose` run, which makes it project data
// that merely happened to be stored in a generated tree. Storing it under the
// aidlc/ roof (beside active-space, above spaces/) gives it the same durability
// the user's intents already have — the harness tree is a replaceable install,
// aidlc/ is the committed workspace — and makes it readable from ANY harness, so
// a teammate on .kiro/ can resolve a scope a teammate on .claude/ composed.
//
// Project-level rather than space-level on purpose: scope resolution is already
// global (`/aidlc --scope <name>` is not space-qualified), so this placement
// matches today's semantics exactly instead of layering a behavior change onto a
// durability fix.
const COMPOSED_SCOPES_SEGMENTS = ["aidlc", "scopes"] as const;

/** Resolve the composed-scope record directory. AIDLC_COMPOSED_SCOPES_DIR is the
 *  env seam (mirrors AIDLC_RULES_DIR / AIDLC_SCOPE_GRID) so fixture tests can
 *  isolate from a real workspace, and so init's staged refresh can point compile
 *  at the PROJECT's records while everything else reads the staged tree. Ladder
 *  matches rulesDir(): env seam → project-dir workspace root → this tool's
 *  location → the executable's packaged distribution. Evaluated at call time. */
function composedScopesDir(): string {
  if (process.env.AIDLC_COMPOSED_SCOPES_DIR) return process.env.AIDLC_COMPOSED_SCOPES_DIR;
  const projectRecords = join(runtimeProjectDir(), ...COMPOSED_SCOPES_SEGMENTS);
  if (existsSync(projectRecords)) return projectRecords;
  const moduleRecords = join(__FILE_DIR, "..", "..", ...COMPOSED_SCOPES_SEGMENTS);
  if (existsSync(moduleRecords)) return moduleRecords;
  return resolveDistributionPath(COMPOSED_SCOPES_SEGMENTS);
}

// The generated region that carries a record's EXECUTE/SKIP grid. A record the
// writer produced is exactly the harness scope `.md` plus this one appended region,
// so projecting it into the harness tree is a pure strip and back-filling from an
// existing harness pair is a pure append — neither direction re-renders
// frontmatter, so no authored identity or prose is reformatted.
//
// The identity is everything ABOVE the region. Anything a user appends BELOW the
// END sentinel stays in the record — nothing rewrites an existing record, so it is
// never lost from disk — but it is not part of the identity and so does not reach
// the harness projection. Read the region as the end of the authored file, not as
// a divider with authored territory on both sides; the guide says so where it
// describes the record's shape. For the same reason the byte-stability this format
// guarantees is a property of records the writer produced: a hand-compacted grid
// fence or extra blank lines before the region re-render to different bytes, and a
// hand-authored region is indistinguishable from a generated one by design.
//
// The boundary is an HTML-comment sentinel pair, not a Markdown heading, because
// the identity half is PROSE THE USER WROTE. A heading like "## Stage Grid" is
// something a scope author can legitimately write while documenting their own
// plan; anchoring on it let an authored heading capture the split, so the parser
// adopted the first ```json fence in the user's prose as the grid — resolving the
// scope to a different set of executed stages — and dropped every authored line
// after the collision on the next write-back. A sentinel a user will not type by
// accident removes that class of bug, and it matches how this repo already fences
// generated regions inside authored files (tables.md's `<!-- BEGIN: compiled ... -->`
// blocks, the scope-stage matrix in the guide, plugin prose fragments).
const COMPOSED_GRID_BEGIN =
  "<!-- BEGIN aidlc composed-scope-grid: generated by `aidlc engine graph compile` — reshape the plan through /aidlc compose, not by editing here -->";
const COMPOSED_GRID_END = "<!-- END aidlc composed-scope-grid -->";

export interface ComposedScopeRecord {
  /** The scope name from frontmatter (the grid key and `--scope` argument). */
  name: string;
  /** The harness-tree projection: everything above the generated grid region. */
  identity: string;
  /** The EXECUTE/SKIP grid this scope resolves to. */
  stages: Record<string, "EXECUTE" | "SKIP">;
}

export { isScopeName };

/** `file` inside `dir`, or a throw when the joined path would land anywhere else. */
function fileInside(dir: string, file: string): string {
  const path = join(dir, file);
  if (dirname(resolve(path)) !== resolve(dir)) {
    throw new Error(`Refusing to write ${path}: it is not inside ${dir}.`);
  }
  return path;
}

/** Split a record body into its harness projection and its grid. Throws with the
 *  offending path named on any malformed input: a record is user data whose whole
 *  purpose is to survive, so a silent skip would reintroduce exactly the quiet
 *  loss this mechanism exists to prevent. */
export function parseComposedScopeRecord(
  body: string,
  filePath: string,
): ComposedScopeRecord {
  const fm = frontmatterBlock(body);
  if (fm === null) throw new Error(`Composed scope record missing frontmatter: ${filePath}`);
  const name = scalarField(fm, "name");
  if (!name) {
    throw new Error(`Composed scope record ${filePath} missing required frontmatter: name`);
  }
  if (!isScopeName(name)) {
    throw new Error(
      `Composed scope record ${filePath} has a name a scope cannot have. Rename the scope to ${SCOPE_NAME_RULE}.`,
    );
  }
  // Exactly one sentinel pair, or refuse. Duplicates would make the split
  // ambiguous, and an ambiguous split is how a wrong grid gets adopted silently —
  // the failure this format exists to prevent. Counted rather than searched from
  // one end so a hand-edited record cannot resolve to "whichever end we happened
  // to pick".
  const begins = body.split(COMPOSED_GRID_BEGIN).length - 1;
  const ends = body.split(COMPOSED_GRID_END).length - 1;
  if (begins === 0 || ends === 0) {
    throw new Error(
      // Both sentinels are printed in full, not elided. A record does not parse
      // unless they are byte-exact, so a truncated one would leave the hand-restore
      // route named here unreachable.
      `Composed scope record ${filePath} has no generated grid region. It must end with ` +
        `the \`${COMPOSED_GRID_BEGIN}\` / \`${COMPOSED_GRID_END}\` sentinel pair ` +
        `wrapping a \`\`\`json fence with {"stages": {...}}. Recover by deleting this record and ` +
        `re-running compile (the harness pair is back-filled), or by restoring the region by hand.`,
    );
  }
  if (begins > 1 || ends > 1) {
    throw new Error(
      `Composed scope record ${filePath} has ${begins} BEGIN and ${ends} END grid sentinels; ` +
        `exactly one of each is required. Remove the duplicates so the generated region is ` +
        `unambiguous.`,
    );
  }
  const beginAt = body.indexOf(COMPOSED_GRID_BEGIN);
  const endAt = body.indexOf(COMPOSED_GRID_END);
  if (endAt < beginAt) {
    throw new Error(
      `Composed scope record ${filePath} has its END grid sentinel before its BEGIN sentinel.`,
    );
  }
  // Search only INSIDE the region, so a ```json fence in the authored prose can
  // never be mistaken for the grid.
  const region = body.slice(beginAt + COMPOSED_GRID_BEGIN.length, endAt);
  const fence = /```json\s*\n([\s\S]*?)```/.exec(region);
  if (fence === null) {
    throw new Error(
      `Composed scope record ${filePath} has a generated grid region with no ` +
        "```json fence inside it.",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fence[1]);
  } catch (err) {
    throw new Error(
      `Composed scope record ${filePath} has an unparseable grid fence: ${errorMessage(err)}`,
    );
  }
  const stagesRaw = (parsed as { stages?: unknown } | null)?.stages;
  if (typeof stagesRaw !== "object" || stagesRaw === null || Array.isArray(stagesRaw)) {
    throw new Error(
      `Composed scope record ${filePath}: the grid fence must be an object with a ` +
        `"stages" member mapping stage slugs to EXECUTE or SKIP.`,
    );
  }
  const stages: Record<string, "EXECUTE" | "SKIP"> = {};
  for (const [slug, action] of Object.entries(stagesRaw as Record<string, unknown>)) {
    if (action !== "EXECUTE" && action !== "SKIP") {
      throw new Error(
        `Composed scope record ${filePath}: stage "${slug}" has invalid action ` +
          `${JSON.stringify(action)} (expected EXECUTE or SKIP).`,
      );
    }
    stages[slug] = action;
  }
  return { name, identity: body.slice(0, beginAt).replace(/\n+$/, "\n"), stages };
}

/** Render a record from a harness identity `.md` plus a grid — the back-fill and
 *  compose-write shape. Stage keys are emitted in the grid's own order so a
 *  round-trip through parse/render is byte-stable, including when the identity's
 *  own prose contains Markdown headings or ```json fences of its own. Refuses an
 *  identity that already carries a grid sentinel: that would emit a record with
 *  two regions, which parse then rejects, so catching it here names the real
 *  cause at the point the bad input arrives. */
export function renderComposedScopeRecord(
  identity: string,
  stages: Record<string, "EXECUTE" | "SKIP">,
  identityPath?: string,
): string {
  if (identity.includes(COMPOSED_GRID_BEGIN) || identity.includes(COMPOSED_GRID_END)) {
    // Named like every other error in this feature: the throw aborts compile after
    // stage-graph.json and scope-grid.json are already written, so every later
    // compile fails the same way and this message is all the user gets. The caller
    // is reading the offending file, so it can always say which one.
    throw new Error(
      `Composed scope identity${identityPath === undefined ? "" : ` ${identityPath}`}` +
        " already contains an aidlc composed-scope-grid sentinel; " +
        "it must hold only the authored scope file, not a generated grid region.",
    );
  }
  const grid = `${JSON.stringify({ stages }, null, 2)}\n`;
  return `${identity.replace(/\n+$/, "")}\n\n${COMPOSED_GRID_BEGIN}\n\n\`\`\`json\n${grid}\`\`\`\n\n${COMPOSED_GRID_END}\n`;
}

/** Load every composed-scope record, keyed by scope name. Absent directory → {}
 *  (the overwhelmingly common case: no scope has been composed yet). Sorted read
 *  so the derived fold-back order is platform-independent. */
export function loadComposedScopeRecords(): Record<string, ComposedScopeRecord> {
  const dir = composedScopesDir();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return {};
  }
  const out: Record<string, ComposedScopeRecord> = {};
  for (const f of files) {
    const filePath = join(dir, f);
    const record = parseComposedScopeRecord(readFileSync(filePath, "utf-8"), filePath);
    const previous = out[record.name];
    if (previous) {
      throw new Error(
        `Duplicate composed scope name "${record.name}" in ${filePath}. Rename one of them.`,
      );
    }
    out[record.name] = record;
  }
  return out;
}

/** The record directory as a WRITE target. Mutation is project-owned: the module
 *  and packaged-distribution rungs of composedScopesDir()'s read ladder are read
 *  fallbacks and must never be written to (same discipline as
 *  mutableScopeGridPath). */
function mutableComposedScopesDir(projectDir: string): string {
  if (process.env.AIDLC_COMPOSED_SCOPES_DIR) return process.env.AIDLC_COMPOSED_SCOPES_DIR;
  const dir = join(projectDir, ...COMPOSED_SCOPES_SEGMENTS);
  refuseLinkOnTheWay(projectDir, dir);
  return dir;
}

function mutableScopesDir(projectDir: string): string {
  return process.env.AIDLC_SCOPES_DIR
    ?? resolveHarnessPath(["scopes"], { mutable: true, projectDir });
}

/** May compile WRITE the record ⇄ projection pair?
 *
 *  A record and the identity file it projects to (or was derived from) must live
 *  in the same install: they are two views of one scope. The two directories have
 *  independent env seams, so a caller that isolates one and not the other would
 *  make compile derive a record from a fixture scope and write it into the real
 *  workspace — inventing a durable definition for a scope the install does not
 *  have. Requiring the seams to be set together (or neither) makes that
 *  impossible; reads are unaffected, so the grid fold-back still works under a
 *  half-isolated fixture. */
function composedScopeWritesEnabled(): boolean {
  return (process.env.AIDLC_SCOPES_DIR !== undefined) ===
    (process.env.AIDLC_COMPOSED_SCOPES_DIR !== undefined);
}

/** Locate the harness scope identity file declaring `name`. Matches on
 *  frontmatter rather than assuming the `aidlc-<name>.md` stem, so a scope whose
 *  file was renamed still round-trips (the filename/name consistency doctor check
 *  reports the mismatch separately; losing the scope over it would be worse). */
function harnessScopeFileFor(projectDir: string, name: string): string | null {
  const dir = mutableScopesDir(projectDir);
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return null;
  }
  for (const f of files) {
    const path = join(dir, f);
    try {
      const fm = frontmatterBlock(readFileSync(path, "utf-8"));
      if (fm !== null && scalarField(fm, "name") === name) return path;
    } catch {
      /* unreadable file: the schema checks own it */
    }
  }
  return null;
}

/** PROJECT records into the harness tree: write `scopes/aidlc-<name>.md` for every
 *  record whose identity file is absent. This is the recovery half — an engine
 *  reinstall that replaced the harness tree loses the projection, and the next
 *  compile puts it back from the durable record.
 *
 *  MUST run before the transpose: the fold-back only resurrects a grid column
 *  whose scope identity file exists (a column without one is an orphan, not a
 *  composed scope), so a record whose projection is still missing would be
 *  skipped. Returns the names written, so the caller can drop stale caches.
 *
 *  Writes ONLY when the identity file is absent — a present one is left alone
 *  rather than overwritten from the record, so a hand-edit to the harness copy is
 *  never destroyed. The behavioral half is authoritative regardless: the grid
 *  column always comes from the record (see composedFoldBack), so a divergent
 *  identity file can only drift on descriptive frontmatter (depth, keywords,
 *  description), never on which stages the scope runs. */
export function materializeComposedScopeIdentities(projectDir: string): string[] {
  if (!composedScopeWritesEnabled()) return [];
  const records = loadComposedScopeRecords();
  const written: string[] = [];
  for (const name of Object.keys(records).sort()) {
    if (harnessScopeFileFor(projectDir, name) !== null) continue;
    const dir = mutableScopesDir(projectDir);
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(fileInside(dir, `aidlc-${name}.md`), records[name].identity);
    written.push(name);
  }
  return written;
}

/** BACK-FILL records from the harness tree: for a composed scope that exists only
 *  as a harness `.md` + grid column (an install composed before records existed),
 *  write the durable `aidlc/scopes/<name>.md`. One-way and one-time — once the
 *  record exists it is the source and this does nothing.
 *
 *  Runs AFTER the transpose because the emitted grid is what names the composed
 *  columns and carries their authoritative cells. Never overwrites an existing
 *  record. Returns the names written. */
export function backfillComposedScopeRecords(
  projectDir: string,
  gridOnlyNames: ReadonlySet<string>,
  gridJson: string,
): string[] {
  if (gridOnlyNames.size === 0 || !composedScopeWritesEnabled()) return [];
  let grid: ScopeGrid;
  try {
    grid = JSON.parse(gridJson) as ScopeGrid;
  } catch {
    return [];
  }
  const dir = mutableComposedScopesDir(projectDir);
  const written: string[] = [];
  for (const name of [...gridOnlyNames].sort()) {
    if (!isScopeName(name)) continue;
    const stages = grid[name]?.stages;
    if (stages === undefined) continue;
    const identityPath = harnessScopeFileFor(projectDir, name);
    if (identityPath === null) continue;
    const recordPath = fileInside(dir, `${name}.md`);
    if (existsSync(recordPath)) continue;
    mkdirSync(dir, { recursive: true });
    writeFileAtomic(
      recordPath,
      renderComposedScopeRecord(
        readFileSync(identityPath, "utf-8"),
        stages as Record<string, "EXECUTE" | "SKIP">,
        identityPath,
      ),
    );
    written.push(name);
  }
  return written;
}

/** Compile the stage graph and project every composed scope into the harness
 *  tree. Composed scopes are durable in aidlc/scopes/ and PROJECTED into the
 *  harness tree. Restore any missing projection first (the fold-back only
 *  resurrects a grid column whose identity file exists), then compile, then
 *  back-fill a record for any composed scope that still lives only in the
 *  harness tree. The caller holds the workspace lock around all three, so a
 *  reader never observes a scope half-restored. */
export function writeCompiledGraphLocked(projectDir: string): void {
  if (materializeComposedScopeIdentities(projectDir).length > 0) __resetGraphCache();
  const { json, gridJson, composedScopes } = compileStageGraph({ teamFolders: teamRuleFolders(projectDir) });
  writeFileAtomic(mutableStageGraphPath(projectDir), json);
  writeFileAtomic(mutableScopeGridPath(projectDir), gridJson);
  backfillComposedScopeRecords(projectDir, composedScopes.gridOnlyNames, gridJson);
}

/** Save a plan as a reusable scope: write its durable record under
 *  aidlc/scopes/, then compile, which projects the record into the harness tree
 *  (the scope `.md` and its scope-grid.json column) so `--scope <name>` resolves
 *  at once. The caller holds the workspace lock and has checked that the name
 *  is free. `record` audits the save once it compiled; if it throws, the save
 *  rolls back like a failed compile. Returns the record path. */
export function saveComposedScope(
  projectDir: string,
  identity: string,
  stages: Record<string, "EXECUTE" | "SKIP">,
  name: string,
  record: () => void = () => {},
): string {
  if (!composedScopeWritesEnabled()) {
    throw new Error(
      "Cannot save a scope while only one of AIDLC_SCOPES_DIR and AIDLC_COMPOSED_SCOPES_DIR is set; set both or neither.",
    );
  }
  const dir = mutableComposedScopesDir(projectDir);
  const recordPath = join(dir, `${name}.md`);
  if (existsSync(recordPath)) throw new Error(`A saved scope record already exists at ${recordPath}.`);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(recordPath, renderComposedScopeRecord(identity, stages, recordPath));
  __resetGraphCache();
  try {
    writeCompiledGraphLocked(projectDir);
    record();
  } catch (error) {
    // Roll back so the name stays free and a retry starts clean: the record,
    // the identity file this save projected, and a compile without them.
    let rollback = "";
    try {
      rmSync(recordPath, { force: true });
      const projected = harnessScopeFileFor(projectDir, name);
      if (projected !== null) rmSync(projected, { force: true });
      __resetGraphCache();
      writeCompiledGraphLocked(projectDir);
    } catch (rollbackError) {
      rollback = ` Undoing the save also failed (${errorMessage(rollbackError)}); ` +
        `remove ${recordPath} if it is still there, then run \`aidlc engine graph compile\`.`;
    }
    throw new Error(`${errorMessage(error)}${rollback}`);
  } finally {
    __resetGraphCache();
  }
  return recordPath;
}

let _graph: GraphStage[] | null = null;
let _artifactsRegistry: ReadonlySet<string> | null = null;
let _scopeGrid: ScopeGrid | null = null;

/** Reset all module-level caches. Test-only — used when fixture
 *  injection via AIDLC_STAGE_GRAPH swaps the backing file mid-process.
 *  Also resets lib.ts's scope-mapping and agent caches (AIDLC_SCOPE_MAPPING /
 *  AIDLC_AGENTS_DIR env-seams) because compile/export consumers read them in
 *  the same call; resetting only the local cache leaves stale fixture views. */
export function __resetGraphCache(): void {
  _graph = null;
  _artifactsRegistry = null;
  _scopeGrid = null;
  _resetHarnessDataForTests();
  _resetStageGraphForTests();
  _resetAgentsForTests();
  _resetScopeMappingForTests();
}

/** Load the compiled scope-grid.json (the transpose). Cached. The grid is
 *  the runtime source of truth for EXECUTE/SKIP per scope after the
 *  scope-mapping.json source-of-truth is retired — subgraphForScope and
 *  lib.ts's loadScopeMapping() both read it. Falls back to recompiling
 *  from stage YAML when the file is absent (e.g. a fresh fixture tree)
 *  so callers never see a hard ENOENT for a derivable artifact. */
export function loadScopeGrid(): ScopeGrid {
  if (_scopeGrid !== null) return _scopeGrid;
  // When the AIDLC_SCOPE_MAPPING JSON-fixture seam is active, the grid must
  // come from that SAME fixture's `.stages` slices, not the real compiled
  // grid — otherwise the injected scope set (validScopes) and the grid
  // diverge. loadScopeMapping() already reads the fixture under the seam, so
  // project its `.stages` into the grid shape.
  if (process.env.AIDLC_SCOPE_MAPPING) {
    const mapping = loadScopeMapping();
    const grid: ScopeGrid = {};
    for (const [name, def] of Object.entries(mapping)) {
      grid[name] = { stages: def.stages };
    }
    _scopeGrid = grid;
    return _scopeGrid;
  }
  const p = scopeGridPath();
  try {
    _scopeGrid = JSON.parse(readFileSync(p, "utf-8")) as ScopeGrid;
  } catch {
    // Derive on the fly from the loaded graph when no compiled grid exists.
    _scopeGrid = transposeScopeGrid(loadGraph());
  }
  return _scopeGrid;
}

// --- Field-order pin for canonical JSON emission ---

const FIELD_ORDER = [
  "slug",
  "number",
  "name",
  "plugin",
  "enabled",
  "phase",
  "execution",
  "condition",
  "lead_agent",
  "support_agents",
  "mode",
  "for_each",
  "workspace_requires",
  "produces",
  "optional_produces",
  "produces_kinds",
  "when",
  "consumes",
  "cites",
  "requires_stage",
  "sensors",
  "scopes",
  "ars",
  "reviewer",
  "review_artifact",
  "reviewer_max_iterations",
  "review_class",
  "summary_confirmation",
  "runner",
  "inputs",
  "outputs",
  "rules_in_context",
  "sensors_applicable",
] as const;

// --- Rule resolution ---
//
// Strict-additive runtime model: every applicable rule is concatenated
// into rules_in_context. No drop logic, no overrides, no enforcement
// keyword. Conflicts (narrower contradicting broader policy) are
// rejected at admission gates (practices-discovery, memory gate) by
// section-level LLM check before content reaches the resolver.
//
// Per-stage chain: org → team → project → phase. Pull authoring puts
// the phase→stage relationship on the stage's existing `phase:`
// declaration; the resolver attaches the matching aidlc-phase-<name>.md
// file with no rule-side glob filter. A confirmed learning is a PRACTICE
// (vision §6): the §13 gate appends it under a topical heading in
// team.md / project.md directly — there is no parallel `*-learnings.md`
// surface and no fractional override tier.

export interface RuleFile {
  path: string;          // "aidlc/spaces/default/memory/org.md"
  scope: "org" | "team" | "project" | "phase";
  phase?: string;        // populated only when scope === "phase"
  frontmatter: RuleFrontmatter;
  // `## <heading>` -> concatenated body text, surfaced from the same `raw`
  // loadRules() already reads. The doctor rule-drift check reads this
  // directly (single walking surface) instead of re-reading from `path`
  // (a relative DISPLAY path that would miss the AIDLC_RULES_DIR fixture).
  headings: Map<string, string>;
}

// Filename anchors for the relocated method tree (aidlc/memory/). The layered
// practice files are top-level (org/team/project, plain neutral names — no
// `aidlc-` prefix now that they live under the neutral aidlc/ roof); the
// phase-scoped files are nested under phases/<phase>.md. A confirmed learning
// is a practice (vision §6) — it lands in team.md / project.md directly, so
// there is no `*-learnings.md` slot and no fractional override tier. Anything
// not matching is silently ignored — including user-extension overlays like
// `team-overrides.md`, per 08-rule-system.md.
const RULE_FILE_REGEX = /^(org|team|project)\.md$/;
// Phase rule files live in phases/<phase>.md (the flat aidlc-phase-<phase>.md
// scheme moved under a nested phases/ dir in the aidlc/memory/ relocation).
const PHASE_RULES_SUBDIR = "phases";
const PHASE_FILE_REGEX = /^([a-z][a-z0-9-]*)\.md$/;

// Scope-priority for the deterministic sort — the resolved chain reads
// org → team → project → phase (a clean four-layer additive chain).
const SCOPE_PRIORITY: Record<string, number> = {
  "org": 0,
  "team": 1,
  "project": 2,
  "phase": 3,
};

/** Split a rule-file body into `## <heading>` -> concatenated body text.
 *  Skips fenced code blocks (```), blockquote lines (>), and HTML comment
 *  lines — both single-line (`<!-- ... -->`) AND multi-line (`<!--` ...
 *  `-->` across lines, tracked by an `inComment` flag). The multi-line
 *  flag is the difference from parseMemoryHeadings (lib.ts), which only
 *  skips single-line comments; rule files (e.g. aidlc-org.md's
 *  `## Corrections`) carry multi-line comment blocks whose interior lines
 *  would otherwise count as body and produce false drift candidates.
 *  Private — surfaced to the doctor rule-drift check via RuleFile.headings. */
function parseRuleHeadings(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const normalized = raw.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let current: string | null = null;
  let inFence = false;
  let inComment = false;

  for (const [index, line] of lines.entries()) {
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const trimmed = line.trim();

    // Multi-line HTML comment tracking. A line can both open and close a
    // comment (single-line `<!-- ... -->`) — that is skipped by the body
    // filter below. A line that opens without closing flips inComment;
    // the closing line flips it back. Interior lines never count as body.
    if (inComment) {
      if (trimmed.includes("-->")) inComment = false;
      continue;
    }
    if (trimmed.startsWith("<!--") && !trimmed.includes("-->")) {
      inComment = true;
      continue;
    }

    if (/^## /.test(line)) {
      // A plugin's rules section says whose it is, so doctor's overlap row
      // names the plugin, not the file's own layer, as the source.
      const owner = PLUGIN_RULES_OPENING.exec(lines[index + 1]?.trim() ?? "")?.[1];
      current = `${line.slice(3).trim()}${owner ? ` (plugin ${owner})` : ""}`;
      if (!out.has(current)) out.set(current, "");
      continue;
    }

    if (current === null) continue;

    if (trimmed === "") continue;
    if (/^>/.test(trimmed)) continue;
    if (/^<!--.*-->\s*$/.test(trimmed)) continue;

    const prior = out.get(current) ?? "";
    out.set(current, prior === "" ? trimmed : `${prior}\n${trimmed}`);
  }

  return out;
}

/** The bundled copies of the team's own rule files (TEAM_MEMORY_FILES), which
 *  stand in for a missing one until the project's first piece of work delivers
 *  them. Null once work has begun: a compile then names only the files the
 *  project holds, and a stage reads each file its graph names from the project.
 *  The one check for the compile (teamRuleFolders) and the stage's read of its
 *  rules (rulesContentEntries). */
export function teamFileSeed(projectDir: string): string | null {
  return anyIntentRecordExists(projectDir) ? null : frameworkMemorySeedDir();
}

/** Where a compile reads the team's own rule files (TEAM_MEMORY_FILES) that
 *  the rules folder it walks leaves out: a copy runtime's leaves them out so a
 *  copy never replaces the team's own, and config compiles in that runtime.
 *  The project's own first; until its first piece of work delivers them, the
 *  bundled copies (teamFileSeed), so every stage names them from the setup on. */
export function teamRuleFolders(projectDir: string): string[] {
  const own = join(projectDir, ...MEMORY_SEGMENTS);
  const seed = teamFileSeed(projectDir);
  return seed ? [own, seed] : [own];
}

/** Walk the rules directory and return parsed + validated rule files in
 *  precedence order. Public — the future doctor rule-drift check imports
 *  this same walker (single walking surface, no parser duplication).
 *  Tolerates a missing rules dir (returns []) so the zero-rules edge
 *  case stays clean. `teamFolders` (teamRuleFolders) supplies a team file
 *  the rules dir does not hold, from the first folder holding it. */
export function loadRules(teamFolders: readonly string[] = []): RuleFile[] {
  const dir = rulesDir();
  if (!existsSync(dir)) return [];

  // Each candidate: the absolute on-disk path to read, the display sub-path
  // (relative to aidlc/memory/, e.g. "org.md" or "phases/construction.md")
  // baked into the RuleResolution, the resolved scope, and the phase name when
  // scope === "phase". The method tree is shallow: top-level layered files plus
  // one nested phases/ dir, so the walk is two explicit reads (no recursion).
  type Candidate = {
    rel: string;
    filePath: string;
    scope: RuleFile["scope"];
    phase?: string;
  };
  const candidates: Candidate[] = [];

  // 1. Top-level layered files: org/team/project (the neutral practice files).
  for (const f of readdirSync(dir)) {
    const m = f.match(RULE_FILE_REGEX);
    if (!m) continue;
    const scopeKey = m[1];
    if (scopeKey !== "org" && scopeKey !== "team" && scopeKey !== "project") {
      continue; // unreachable given the regex, but keep the guard explicit
    }
    candidates.push({ rel: f, filePath: join(dir, f), scope: scopeKey });
  }
  for (const name of TEAM_MEMORY_FILES) {
    if (candidates.some((c) => c.rel === name)) continue;
    const filePath = teamFolders.map((folder) => join(folder, name))
      .find((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile());
    const scope = name.match(RULE_FILE_REGEX)?.[1];
    if (filePath && (scope === "team" || scope === "project")) candidates.push({ rel: name, filePath, scope });
  }

  // 2. Phase-scoped files nested under phases/<phase>.md.
  const phasesDir = join(dir, PHASE_RULES_SUBDIR);
  if (existsSync(phasesDir)) {
    for (const f of readdirSync(phasesDir)) {
      const m = f.match(PHASE_FILE_REGEX);
      if (!m) continue;
      candidates.push({
        rel: toPosix(join(PHASE_RULES_SUBDIR, f)),
        filePath: join(phasesDir, f),
        scope: "phase",
        phase: m[1],
      });
    }
  }

  const matched: RuleFile[] = [];
  for (const c of candidates) {
    const raw = readFileSync(c.filePath, "utf-8");
    const fm = parseRuleFrontmatter(raw);
    validateRuleFrontmatter(fm, c.filePath);
    const headings = parseRuleHeadings(raw);

    matched.push({
      path: memoryDisplayPath(c.rel),
      scope: c.scope,
      phase: c.phase,
      frontmatter: fm,
      headings,
    });
  }

  // Deterministic sort: (scope-priority, filename). readdirSync is
  // filesystem-order; non-portable. The sort is the determinism contract
  // that t66's canonical-emitter pin and `--check` rely on.
  matched.sort((a, b) => {
    const pri = SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
    if (pri !== 0) return pri;
    return a.path.localeCompare(b.path);
  });

  return matched;
}

/** Build the strict-additive per-stage chain. Every applicable rule is
 *  included; nothing drops. Length 3 (org+team+project) when no phase
 *  rule applies, 4 (org+team+project+phase) when the stage's
 *  `phase: <name>` matches a phase-rule filename. Length 0 only when
 *  loadRules found no rule file.
 *
 *  Pull authoring: org/team/project attach by filename to every stage
 *  (universal-default tier); the matching phase rule attaches because
 *  the stage already declared `phase: <name>` in its frontmatter — that
 *  declaration is the pull import. No glob filter on the rule side. */
export function resolveRulesForStage(
  stage: GraphStage,
  rules: RuleFile[],
): RuleResolution[] {
  const out: RuleResolution[] = [];
  for (const r of rules) {
    if (r.scope === "org" || r.scope === "team" || r.scope === "project") {
      out.push({ path: r.path, scope: r.scope });
    } else if (r.scope === "phase" && r.phase === stage.phase) {
      out.push({ path: r.path, scope: r.scope });
    }
  }
  return out;
}

// --- Sensor resolution ---
//
// Pull authoring: each stage's frontmatter `sensors: [<id>]` declares
// the manifests that fire when an agent writes a stage output. The
// resolver indexes .claude/sensors/ by id, looks each declared import
// up, and copies the manifest's `matches` filter verbatim into
// sensors_applicable. Unknown ids fail loud at compile — not silently
// at fire time. matches is compile-snapshotted, never re-read by the
// PostToolUse hook (preserves the BGP-stability invariant for in-flight
// workflows).

export interface SensorFile {
  id: string;
  path: string;        // ".claude/sensors/aidlc-<id>.md"
  manifest: SensorManifest;
}

// Filename anchor — sensor manifests live at `.claude/sensors/aidlc-<id>.md`.
// Anything not matching the prefix is silently ignored (mirrors loadRules).
const SENSOR_FILE_REGEX = /^aidlc-([a-z][a-z0-9-]*)\.md$/;

/** Walk the sensors directory and return a Map keyed by manifest id for
 *  O(1) lookup at resolution time. Public — future doctor sensor-drift
 *  check imports this same walker (single walking surface, no parser
 *  duplication). Tolerates a missing sensors dir (returns empty Map) so
 *  the zero-sensors edge case stays clean. Throws on duplicate ids.
 *  readdirSync is filesystem-order; non-portable across macOS/Linux. The
 *  sort is the determinism contract the canonical JSON emitter relies
 *  on (mirrors loadRules above). */
export function loadSensors(): Map<string, SensorFile> {
  const dir = sensorsDir();
  const out = new Map<string, SensorFile>();
  if (!existsSync(dir)) return out;

  for (const f of readdirSync(dir).sort()) {
    const m = f.match(SENSOR_FILE_REGEX);
    if (!m) continue;

    const filenameId = m[1];
    const filePath = join(dir, f);
    const raw = readFileSync(filePath, "utf-8");

    let manifest: SensorManifest;
    try {
      manifest = parseSensorManifest(raw);
    } catch (err) {
      throw new Error(`${filePath}: ${errorMessage(err)}`);
    }

    // Duplicate-id check before full validation so two manifests claiming
    // the same id surface the duplicate error, not a downstream
    // id↔filename mismatch on the second file. The check uses the parsed
    // id (which the schema later cross-validates against the filename).
    if (typeof manifest.id === "string" && out.has(manifest.id)) {
      const previous = mustGet(out, manifest.id, "sensor-manifest dup");
      throw new Error(
        `${filePath}: duplicate sensor id "${manifest.id}" - also declared ` +
          `in ${previous.path}. Rename one of them.`,
      );
    }

    validateSensorManifest(manifest, filePath, filenameId);

    out.set(manifest.id, {
      id: manifest.id,
      path: toPosix(join(harnessDir(), "sensors", f)),
      manifest,
    });
  }

  return out;
}

/** Resolve a stage's `sensors:` imports against the manifest registry.
 *  Throws when an imported id has no matching manifest — authoring
 *  errors fail loud at compile, not silently at fire time. Preserves
 *  declared import order (deterministic emission for the JSON pin). */
export function resolveSensorsForStage(
  stage: GraphStage,
  sensorsById: Map<string, SensorFile>,
): SensorResolution[] {
  const out: SensorResolution[] = [];
  const ids = stage.sensors ?? [];
  for (const id of ids) {
    const sensor = sensorsById.get(id);
    if (!sensor) {
      const known = [...sensorsById.keys()].sort().join(", ") || "(none)";
      throw new Error(
        `Stage "${stage.slug}" imports unknown sensor id "${id}". ` +
          `Known ids: ${known}`,
      );
    }
    const entry: SensorResolution = {
      id: sensor.id,
      path: sensor.path,
      fire_on: sensor.manifest.fire_on,
      default_severity: sensor.manifest.default_severity,
    };
    if (sensor.manifest.category !== undefined) {
      entry.category = sensor.manifest.category;
    }
    if (sensor.manifest.matches !== undefined) {
      entry.matches = sensor.manifest.matches;
    }
    out.push(entry);
  }
  return out;
}

// --- Library API (8 functions) ---

// rules_in_context is populated by compileStageGraph; downstream
// consumers (dispatcher, doctor) read pre-resolved arrays off graph
// nodes — no runtime walks of .claude/rules/.
/** Load the compiled graph (cached). Reads stage-graph.json via
 *  lib.ts's loadStageGraph(). Caller must NOT mutate the returned array.
 *  StageEntry and GraphStage are structurally compatible (GraphStage
 *  extends StageEntry's runtime shape); the validateStageFrontmatter
 *  pass at compile time has populated the extended fields. */
export function loadGraph(): GraphStage[] {
  if (!_graph) {
    // Single trust-boundary cast: stage-graph.json was emitted by
    // canonicalStageGraphJson, which writes only fields declared on
    // GraphStage. The narrowing happens at compile, not at load.
    // type-coverage:ignore-next-line
    _graph = loadStageGraph() as GraphStage[];
  }
  return _graph;
}

/** The project's own compiled graph, for the hook that runs its checks: the install's knows none that a plugin, the
 *  team or a kept learning added. loadGraph() where the two are the same file or a test names one. */
export function loadProjectGraph(projectDir: string): GraphStage[] {
  const own = join(resolveHarnessPath(["tools", "data"], { projectDir, projectData: true }), "stage-graph.json");
  if (process.env.AIDLC_STAGE_GRAPH || own === stageGraphPath()) return loadGraph();
  return (JSON.parse(readFileSync(own, "utf-8")) as GraphStage[]).filter((stage) => stage.enabled !== false);
}

// A stage a plugin added after the work started has no row in the state file's
// Stage Progress, so a transition onto it would write nothing and the stage
// would never read as started or done. Its first transition writes the row
// (not started, with the plan's action) after the rows of its phase that come
// before it in the graph, or before the first one after it. A stage that has a
// row, a slug the graph does not know, or a phase with no rows leaves the
// content as it is.
export function withStageProgressRow(content: string, slug: string): string {
  if (parseCheckboxes(content).some((row) => row.slug === slug)) return content;
  const graph = loadGraph();
  const at = graph.findIndex((stage) => stage.slug === slug);
  if (at === -1) return content;
  const phase = graph[at].phase;
  const lines = content.split("\n");
  const rowsOf = (stages: GraphStage[]) =>
    stages
      .filter((stage) => stage.phase === phase)
      .map((stage) => lines.findIndex((line) => new RegExp(`^- \\[[ xSR?-]\\] ${escapeRegex(stage.slug)} —`).test(line)))
      .filter((row) => row !== -1);
  const before = rowsOf(graph.slice(0, at));
  const after = rowsOf(graph.slice(at + 1));
  const insertAt = before.length > 0 ? Math.max(...before) + 1 : after.length > 0 ? Math.min(...after) : -1;
  if (insertAt === -1) return content;
  const eol = lines[before.length > 0 ? insertAt - 1 : insertAt].endsWith("\r") ? "\r" : "";
  const action = effectivePlanAction(slug, getField(content, "Scope"), content) ?? "EXECUTE";
  lines.splice(insertAt, 0, `- [ ] ${slug} — ${action}${eol}`);
  return lines.join("\n");
}

// True when `slug` runs before the first per-Unit stage of `stages` (a graph in
// run order): Inception and earlier, where the Unit plan itself is made. A team
// that goes back there is changing its Unit plan, which leaves each Unit's own
// work to its claim. False for a slug the graph does not know.
export function beforePerUnitBlock(stages: readonly { slug: string; for_each?: string }[], slug: string): boolean {
  const at = stages.findIndex((stage) => stage.slug === slug);
  const firstPerUnit = stages.findIndex((stage) => isPerUnitStage(stage));
  return at !== -1 && firstPerUnit !== -1 && at < firstPerUnit;
}

/** Stages that produce the given artifact. Empty array = orphan
 *  consumer candidate (doctor surfaces). Unions produces and
 *  optional_produces so a conditionally-produced artifact still resolves to
 *  its producer stage. */
export function producersOf(artifact: string): GraphStage[] {
  return loadGraph().filter(
    (s) =>
      (s.produces ?? []).includes(artifact) ||
      (s.optional_produces ?? []).includes(artifact)
  );
}

/** Stages that consume the given artifact. */
export function consumersOf(artifact: string): GraphStage[] {
  return loadGraph().filter((s) =>
    (s.consumes ?? []).some((c) => c.artifact === artifact)
  );
}

/** Consumed artifacts with more than one loaded producer. Runtime resolution
 *  selects the first producer by graph load order, so callers can surface this
 *  ambiguous configuration before that implicit choice affects a workflow. */
export function consumedArtifactProducerCollisions(): {
  artifact: string;
  producers: string[];
  consumers: string[];
}[] {
  const consumedArtifacts = [
    ...new Set(
      loadGraph().flatMap((stage) =>
        (stage.consumes ?? []).map((consume) => consume.artifact)
      )
    ),
  ].sort();

  return consumedArtifacts
    .map((artifact) => ({
      artifact,
      producers: producersOf(artifact).map((stage) => stage.slug),
      consumers: consumersOf(artifact).map((stage) => stage.slug).sort(),
    }))
    .filter(({ producers }) => producers.length >= 2);
}

/** TPL — the subset of a stage's `produces[]` eligible for a template
 *  override. The template-override layer keys a template off the
 *  output-filename stem (artifact X → X.md, per resolveArtifactPath's
 *  `<...>/${name}.md`), but that stem==artifact key is SOUND only for prose
 *  artifacts: a `*-questions.md` file's sections are the questions asked in
 *  that run and a `*-timestamp.md` marker is a run record, so neither has a
 *  fixed heading set a template could describe; applying one would yield
 *  spurious missing-section findings. The per-sensor
 *  required-sections script gets only --stage/--output-path and so cannot know
 *  the stage's artifact set — the dispatcher (aidlc-sensor.ts) and the
 *  PostToolUse fire hook (aidlc-run-sensors.ts) both hold the GraphStage and
 *  thread this filtered set so a resolved template applies ONLY to a
 *  declared-prose artifact. Lives here so both invocation sites derive it
 *  identically without importing the dispatcher (whose top-level main() would
 *  run on import). */
/** The sensors that read a stage's whole output: given one file, each
 *  evaluates every declared deliverable in that file's folder (the dispatcher
 *  threads --deliverables for them), so one evaluation per folder is the
 *  stage's verdict. The dispatcher and the gate both read this set. */
export const STAGE_WIDE_SENSOR_IDS: ReadonlySet<string> = new Set(["upstream-coverage", "claim-sources"]);

/** The sensors whose script evaluates a set of output paths handed on stdin
 *  (`--paths-stdin json`), each path as it would evaluate it alone. At a codekb
 *  stage, whose outputs span one folder per repository, the gate fires each of
 *  these once for the stage over every repository's files instead of once per
 *  file or folder; every other stage keeps its fires. */
export const PATH_SET_SENSOR_IDS: ReadonlySet<string> = new Set(["required-sections", "upstream-coverage"]);

export function templateEligibleArtifacts(produces: string[]): string[] {
  return (produces ?? []).filter(
    (a) => typeof a === "string" && a.length > 0 && !isMarkerArtifact(a)
  );
}

/** Topological sort of the given subset using Kahn's algorithm with
 *  numeric-order tiebreak. Operates on arbitrary subsets: full graph,
 *  scope sub-DAG, or synthetic test fixtures. Edges to nodes outside
 *  the input subset are ignored. Throws on cycle. */
export function topoSort(stages: GraphStage[]): string[] {
  const inSet = new Set(stages.map((s) => s.slug));

  // inDegree counts only edges where both ends are in the input subset.
  const inDegree = new Map<string, number>();
  for (const s of stages) inDegree.set(s.slug, 0);
  for (const s of stages) {
    for (const dep of s.requires_stage ?? []) {
      if (!inSet.has(dep)) continue;
      inDegree.set(s.slug, (inDegree.get(s.slug) ?? 0) + 1);
    }
  }

  // Priority queue by numeric order. Plain sort is fine at 31-node scale.
  const ready = stages
    .filter((s) => (inDegree.get(s.slug) ?? 0) === 0)
    .sort((a, b) => numericStageOrder(a.number, b.number));

  const result: string[] = [];
  while (ready.length > 0) {
    const next = mustShift(ready, "topoSort.ready");
    result.push(next.slug);
    for (const s of stages) {
      if (!(s.requires_stage ?? []).includes(next.slug)) continue;
      const remaining = (inDegree.get(s.slug) ?? 0) - 1;
      inDegree.set(s.slug, remaining);
      if (remaining === 0) {
        // Insert in numeric order.
        let i = 0;
        while (
          i < ready.length &&
          numericStageOrder(ready[i].number, s.number) < 0
        ) {
          i++;
        }
        ready.splice(i, 0, s);
      }
    }
  }

  if (result.length !== stages.length) {
    throw new Error(
      `topoSort: cycle detected. Processed ${result.length} of ` +
        `${stages.length} nodes. Use findCycles() to enumerate.`
    );
  }
  return result;
}

/** Strongly-connected components of size >= 2, plus self-loops.
 *  Tarjan's algorithm. Works on arbitrary subsets; edges to out-of-
 *  subset nodes ignored. */
export function findCycles(stages: GraphStage[]): string[][] {
  const inSet = new Set(stages.map((s) => s.slug));
  const bySlug = new Map(stages.map((s) => [s.slug, s]));

  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  let idx = 0;
  const cycles: string[][] = [];

  function strongconnect(v: string): void {
    index.set(v, idx);
    lowlink.set(v, idx);
    idx++;
    stack.push(v);
    onStack.add(v);

    const stage = bySlug.get(v);
    const deps = (stage?.requires_stage ?? []).filter((d) => inSet.has(d));
    for (const w of deps) {
      if (!index.has(w)) {
        strongconnect(w);
        lowlink.set(
          v,
          Math.min(
            mustGet(lowlink, v, "Tarjan.lowlink[v]"),
            mustGet(lowlink, w, "Tarjan.lowlink[w]")
          )
        );
      } else if (onStack.has(w)) {
        lowlink.set(
          v,
          Math.min(
            mustGet(lowlink, v, "Tarjan.lowlink[v]"),
            mustGet(index, w, "Tarjan.index[w]")
          )
        );
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = mustPop(stack, "Tarjan.stack");
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);
      // Report SCCs with size >= 2 (real cycles) OR size 1 with self-loop.
      if (scc.length >= 2) {
        cycles.push(scc);
      } else if (scc.length === 1) {
        const self = scc[0];
        const stageObj = bySlug.get(self);
        if ((stageObj?.requires_stage ?? []).includes(self)) {
          cycles.push([self]);
        }
      }
    }
  }

  for (const s of stages) {
    if (!index.has(s.slug)) strongconnect(s.slug);
  }
  return cycles;
}

/** The scope's sub-DAG as a linear array, in the graph's run order
 *  (stageRouteOrder, the order compile writes): scope-mapping's EXECUTE
 *  slice. No topological sort at runtime — run order is a valid topo-
 *  order of the full graph (proven by t65, protected by compile's
 *  invariants) and therefore of any node subset. The future worktree
 *  scheduler will consume the sub-DAG structure directly for
 *  parallelism.
 *
 *  Throws on unknown scope. Returns [] when scope has zero EXECUTE
 *  entries — a legitimate edge case, e.g. a freshly-dropped
 *  .claude/scopes/aidlc-x.md that no stage names yet (valid scope, empty
 *  grid column). Scope validity is the .md-presence authority (validScopes),
 *  not the grid: a scope present as a file but absent from the grid is a
 *  zero-EXECUTE scope, not an unknown one. */
export function subgraphForScope(scope: string): GraphStage[] {
  if (!validScopes().has(scope)) {
    throw new Error(
      `Unknown scope: "${scope}". Valid scopes: ${[...validScopes()].join(", ")}`
    );
  }
  const entry = loadScopeGrid()[scope];
  const executeSlugs = new Set(
    Object.entries(entry?.stages ?? {})
      .filter(([, action]) => action === "EXECUTE")
      .map(([slug]) => slug)
  );
  return loadGraph().filter((s) => executeSlugs.has(s.slug));
}

/** Rank every graph/plugin-authored stock scope by grid distance from the given
 *  EXECUTE/SKIP grid: `{scope, diff, differs}` sorted by diff then name.
 *  Composer-authored entries appended to scope-grid.json are deliberately
 *  excluded. Distance covers the union of proposal and stock keys, so missing
 *  proposal stages and unknown extras are differences rather than invisible
 *  overlap. Shared by `ars` (against the complete mechanical screen grid) and
 *  `validate-grid` (against the composer's proposal); only the latter is a
 *  front/report stock-match authority. */
/** The stock scopes a code-findings report can run on (`validate-grid
 *  --report`): the composer contract's report rule, bugfix, or security-patch
 *  when a hotspot must deploy. */
const REPORT_FIX_SCOPES: readonly string[] = ["bugfix", "security-patch"];

export function nearestStockScopes(
  grid: Record<string, "EXECUTE" | "SKIP">
): Array<{ scope: string; diff: number; differs: string[] }> {
  const stockScopeNames = stageDeclaredScopeNames(loadGraph());
  return Object.entries(loadScopeGrid())
    // Composer-authored scopes are appended only to scope-grid.json; no stage
    // declares them. They remain runnable but must never become stock-match
    // candidates for an unrelated later composition.
    .filter(([scope]) => stockScopeNames.has(scope))
    .map(([scope, def]) => {
      const differs: string[] = [];
      const slugs = new Set([
        ...Object.keys(def.stages),
        ...Object.keys(grid),
      ]);
      for (const slug of slugs) {
        if (grid[slug] !== def.stages[slug]) differs.push(slug);
      }
      return { scope, diff: differs.length, differs };
    })
    .sort((a, b) => a.diff - b.diff || a.scope.localeCompare(b.scope));
}

/** Resolve a scope's plan: the EXECUTE/SKIP slice over the full graph in
 *  numeric order, shaped `{slug, phase, action}` — byte-identical to
 *  lib.ts's stagesInScope() / the legacy scope-mapping-derived plan. The
 *  `aidlc-graph resolve` subcommand writes this to .aidlc-engine/plan.json. The
 *  parity test asserts this matches the legacy plan across all 11 scopes. */
export function resolvePlanForScope(
  scope: string
): Array<{ slug: string; phase: string; action: "EXECUTE" | "SKIP" }> {
  if (!validScopes().has(scope)) {
    throw new Error(
      `Unknown scope: "${scope}". Valid scopes: ${[...validScopes()].join(", ")}`
    );
  }
  const entry = loadScopeGrid()[scope];
  const stages = entry?.stages ?? {};
  return loadGraph()
    .map((s) => ({
      slug: s.slug,
      phase: s.phase,
      action: stages[s.slug] === "EXECUTE" ? ("EXECUTE" as const) : ("SKIP" as const),
    }));
}

/** Validate a scope's sub-DAG. Returns structured result so callers
 *  (doctor, future CI hooks) can tier severity:
 *    - errors:     orphan consumes (artifact has no producer anywhere).
 *                  Hard graph-level bugs.
 *    - advisories: off-path producer (artifact produced by a stage
 *                  not on this scope's path — the scope author chose
 *                  the shortcut and is responsible for the upstream
 *                  work).
 *
 *  consumes[].required: false is silent (not error, not advisory —
 *  optional consumes missing producers is a first-class valid state).
 *
 *  opts.projectType filters conditional_on: brownfield/greenfield
 *  consumes. Without projectType, conditional consumes are checked as
 *  if they fire; advisories for scope-skipped producers still surface.
 *
 *  Extend opts rather than adding a new function. */
export function validateScope(
  scope: string,
  opts?: { projectType?: "brownfield" | "greenfield" }
): ScopeValidation {
  // Delegate to the arbitrary-grid core over the named scope's EXECUTE set.
  // Default (lenient) mode preserves this function's historical behavior
  // byte-for-byte: off-path producers advise, only a TRUE orphan errors.
  const subgraph = subgraphForScope(scope); // throws on unknown scope (unchanged)
  const grid: Record<string, "EXECUTE" | "SKIP"> = {};
  for (const s of loadGraph()) grid[s.slug] = "SKIP";
  for (const s of subgraph) grid[s.slug] = "EXECUTE";
  return validateGrid(grid, { ...opts, label: scope });
}

/** Validate an ARBITRARY {slug -> EXECUTE|SKIP} grid - the composer's
 *  proposal shape, not yet a named scope. Same dependency walk as
 *  validateScope (which now delegates here), with one addition:
 *
 *    opts.strict - RECOMPOSE MODE. Promotes the off-path-producer advisory
 *    to a hard ERROR: a required consume whose producer exists in the graph
 *    but is not on the proposed EXECUTE set REJECTS the grid instead of
 *    advising. Plain (lenient) validation returns valid:true for that case
 *    because a pre-composed scope's author owns the upstream work; an
 *    IN-FLIGHT re-shape has no such author guarantee - an ADD whose producer
 *    was SKIPped would run starved, so it must be refused, not advised.
 *
 *  The TRUE-orphan hard error (no producer anywhere in the graph) applies in
 *  BOTH modes. Unknown slugs in the grid error in both modes too - a typo'd
 *  stage name must never pass as an implicit SKIP.
 *
 *  opts.projectType filters conditional_on consumes exactly as
 *  validateScope does; greenfield also leaves reverse-engineering out of the
 *  summary counts, as creation does. opts.label names the grid in messages
 *  (defaults to "proposed grid"). */
export function validateGrid(
  grid: Record<string, string>,
  opts?: {
    projectType?: "brownfield" | "greenfield";
    strict?: boolean;
    label?: string;
  }
): ScopeValidation {
  const label = opts?.label ?? "proposed grid";
  const graph = loadGraph();
  const knownSlugs = new Set(graph.map((s) => s.slug));
  const errors: string[] = [];
  const advisories: string[] = [];

  // Reject unknown slugs up front (a typo silently treated as SKIP would
  // validate a different plan than the one proposed).
  for (const slug of Object.keys(grid)) {
    if (!knownSlugs.has(slug)) {
      errors.push(
        `Grid names unknown stage "${slug}" - not in the compiled stage graph.`
      );
    }
    const action = grid[slug];
    if (action !== "EXECUTE" && action !== "SKIP") {
      errors.push(
        `Grid entry "${slug}" has invalid action "${action}" (expected EXECUTE or SKIP).`
      );
    }
  }
  const missingSlugs = graph
    .map((stage) => stage.slug)
    .filter((slug) => !(slug in grid));
  if (missingSlugs.length > 0) {
    errors.push(
      `Grid is missing ${missingSlugs.length} compiled stage entr${missingSlugs.length === 1 ? "y" : "ies"}: ` +
        `${missingSlugs.join(", ")}. Every compiled stage must be explicitly EXECUTE or SKIP.`,
    );
  }

  for (const { stage, artifact, producers } of unmadeInputs(grid, opts?.projectType)) {
    if (producers.length === 0) {
      errors.push(
        `Stage "${stage.slug}" requires artifact "${artifact}" ` +
          `but no stage in the graph produces it.`
      );
      continue;
    }
    const message =
      `Stage "${stage.slug}" requires artifact "${artifact}" ` +
      `whose producer(s) [${producers.map((p) => p.slug).join(", ")}] ` +
      `are not on the "${label}" path.`;
    if (opts?.strict) {
      errors.push(
        `${message} Strict (recompose) mode rejects a starved required input.`
      );
    } else {
      advisories.push(`${message} Ensure existing artifact is current.`);
    }
  }

  // The ceremony count travels with the validation so the composer relays the
  // validator's numbers, not a hand recount. Computed over the raw proposal
  // entries; unknown slugs already produced errors above and contribute only to
  // total/execute per gridCostSummary's graph-lookup guard. Counted as
  // creation runs the grid, so the offer's numbers are the ones creation prints.
  const summary = gridCostSummary(
    asCreated(grid, opts?.projectType) as Record<string, "EXECUTE" | "SKIP">,
  );
  // Distance to each stock scope travels with the validation for the same
  // reason as summary: the match decision must ride the validator's numbers.
  // Unknown and missing slugs already errored above; the ranking still counts
  // them so an invalid partial grid can never look like an exact stock match.
  const nearest_stock = nearestStockScopes(
    grid as Record<string, "EXECUTE" | "SKIP">,
  );
  return { valid: errors.length === 0, errors, advisories, summary, nearest_stock };
}

/** `grid` as creation runs it: a new project skips Reverse Engineering, so
 *  the plan offer's counts and its skip line leave it out there too. */
function asCreated(
  grid: Record<string, string>,
  projectType?: "brownfield" | "greenfield",
): Record<string, string> {
  return projectType === "greenfield" && grid["reverse-engineering"] === "EXECUTE"
    ? { ...grid, "reverse-engineering": "SKIP" }
    : grid;
}

/** Each required input `grid` leaves unmade: a stage it runs whose required
 *  artifact no stage it runs produces (`producers` empty when no stage in the
 *  graph does). In stage order, then consume order. The one walk behind
 *  validateGrid's errors and advisories, the plan offer's skippedInputs and
 *  the stages planChangeStarvation names.
 *  required: false is silent; projectType filters conditional_on consumes. */
function unmadeInputs(
  grid: Record<string, string>,
  projectType?: "brownfield" | "greenfield",
): Array<{ stage: GraphStage; artifact: string; producers: GraphStage[] }> {
  const graph = loadGraph();
  const onPath = new Set(graph.filter((s) => grid[s.slug] === "EXECUTE").map((s) => s.slug));
  const subgraph = graph
    .filter((s) => onPath.has(s.slug))
    .sort((a, b) => numericStageOrder(a.number, b.number));
  const unmade: Array<{ stage: GraphStage; artifact: string; producers: GraphStage[] }> = [];
  for (const stage of subgraph) {
    for (const consume of stage.consumes ?? []) {
      if (!consume.required) continue;
      if (consume.conditional_on && projectType && consume.conditional_on !== projectType) continue;
      const producers = producersOf(consume.artifact);
      if (producers.some((p) => onPath.has(p.slug))) continue;
      unmade.push({ stage, artifact: consume.artifact, producers });
    }
  }
  return unmade;
}

export interface UnmetPlanInput {
  stage: string;
  artifact: string;
}

export function unmetProducerInPlan(
  stages: readonly StageEntry[],
  plan: Readonly<Record<string, "EXECUTE" | "SKIP">>,
): UnmetPlanInput[] {
  const unmet: UnmetPlanInput[] = [];
  for (const stage of stages) {
    const artifact = stage.when?.["producer-in-plan"];
    if (artifact === undefined || plan[stage.slug] !== "EXECUTE") continue;
    const produced = stages.some((producer) =>
      plan[producer.slug] === "EXECUTE" &&
      [...(producer.produces ?? []), ...(producer.optional_produces ?? [])].includes(artifact)
    );
    if (!produced) unmet.push({ stage: stage.slug, artifact });
  }
  return unmet;
}

/** What a plan change newly leaves its stages without, judged strict: each
 *  error the changed plan has that the plan before it does not, the stages
 *  those errors name, once each, in stage order, and the stages the change
 *  skips that make what they lose (`from`). The one check behind
 *  recompose's refusal and the line a person's skip says, so the two never
 *  disagree. A diff, since a stock scope may leave inputs unmade by design
 *  (bugfix's code-generation reads unit-of-work from the skipped
 *  units-generation). A stage already done counts as run in both plans; one
 *  the change puts back (`putBack`) is judged as the plan had it before its
 *  skip. */
export function planChangeStarvation(
  plan: (slug: string) => string | undefined,
  stateContent: string,
  change: { skip: readonly string[]; add: readonly string[]; putBack?: ReadonlySet<string> },
  label: string,
): { errors: string[]; stages: string[]; from: string[] } {
  const base: Record<string, string> = {};
  for (const stage of loadGraph()) base[stage.slug] = plan(stage.slug) === "EXECUTE" ? "EXECUTE" : "SKIP";
  const proposed: Record<string, string> = { ...base };
  for (const slug of change.skip) proposed[slug] = "SKIP";
  for (const slug of change.add) proposed[slug] = "EXECUTE";
  for (const box of parseCheckboxes(stateContent)) {
    if (box.state !== "completed") continue;
    base[box.slug] = "EXECUTE";
    proposed[box.slug] = "EXECUTE";
  }
  for (const slug of change.add) if (change.putBack?.has(slug)) base[slug] = "EXECUTE";
  const declared = (getField(stateContent, "Project Type") || "").toLowerCase();
  const projectType = declared === "brownfield" || declared === "greenfield" ? declared : undefined;
  const before = new Set(validateGrid(base, { strict: true, projectType, label }).errors);
  const key = (gap: { stage: GraphStage; artifact: string }): string => `${gap.stage.slug} ${gap.artifact}`;
  const had = new Set(unmadeInputs(base, projectType).map(key));
  const gaps = unmadeInputs(proposed, projectType).filter((gap) => !had.has(key(gap)));
  return {
    errors: validateGrid(proposed, { strict: true, projectType, label }).errors.filter((error) => !before.has(error)),
    stages: [...new Set(gaps.map((gap) => gap.stage.slug))],
    from: change.skip.filter((slug) => gaps.some((gap) => gap.producers.some((producer) => producer.slug === slug))),
  };
}

/** The stages a custom plan skips, for the offer's one line: every stage it
 *  drops from `base`, the stock scope it runs on (planChangesBetween, the list
 *  creation records as Stages skipped), and every skipped producer of an input
 *  a kept stage needs that `base` does not leave unmade too (the plan added a
 *  stage that needs it). A stock scope leaves some inputs unmade by design (t66
 *  pins those edges), so those name nothing. Each is named with every kept stage
 *  that uses what it makes, none when no kept stage does, so the line is whole.
 *  Display names, in stage order. */
function skippedInputs(
  plan: Record<string, string>,
  base: Record<string, "EXECUTE" | "SKIP">,
  projectType?: "brownfield" | "greenfield",
): SkippedInput[] {
  const key = (gap: { stage: GraphStage; artifact: string }): string => `${gap.stage.slug} ${gap.artifact}`;
  const onBase = new Set(unmadeInputs(base, projectType).map(key));
  const gaps = unmadeInputs(plan, projectType).filter((gap) => gap.producers.length > 0);
  const dropped = planChangesBetween(
    asCreated(base, projectType) as Record<string, "EXECUTE" | "SKIP">,
    asCreated(plan, projectType),
  ).skip;
  const named = new Set([
    ...dropped,
    ...gaps.filter((gap) => !onBase.has(key(gap))).flatMap((gap) => gap.producers.map((p) => p.slug)),
  ]);
  return loadGraph()
    .filter((s) => named.has(s.slug))
    .sort((a, b) => numericStageOrder(a.number, b.number))
    .map((producer) => ({
      stage: producer.name,
      used_by: [...new Set(
        gaps.filter((gap) => gap.producers.some((p) => p.slug === producer.slug)).map((gap) => gap.stage.name),
      )],
    }));
}

/** The offer's one line for what a custom plan skips (skippedInputs), as the
 *  person reads it: each stage, with the kept stages that use what it makes.
 *  Two stages join with ", and" when either is used by others, more than two
 *  with semicolons then, so the "which" parts do not run together. A list of
 *  names that holds one with "and" in it (Build and Test) takes a comma before
 *  its last "and", so that name reads whole. */
function skippedNote(skipped: readonly SkippedInput[]): string {
  const names = (list: readonly string[]): string =>
    list.length === 1
      ? list[0]
      : `${list.slice(0, -1).join(", ")}${list.some((name) => name.includes(" and ")) ? "," : ""} and ${list[list.length - 1]}`;
  const parts = skipped.map(({ stage, used_by }) =>
    used_by.length === 0 ? stage : `${stage}, which ${names(used_by)} ${used_by.length === 1 ? "uses" : "use"}`);
  const which = skipped.some(({ used_by }) => used_by.length > 0);
  const list = !which || parts.length === 1
    ? names(parts)
    : parts.length === 2
      ? `${parts[0]}, and ${parts[1]}`
      : `${parts.slice(0, -1).join("; ")}; and ${parts[parts.length - 1]}`;
  return `This plan skips ${list}.`;
}

/** Check a composer proposal's `scopeSettings` member. All four keys are
 *  required so the gate row and the scope file name the same values, and each
 *  must be the exact word the scope loader accepts: a custom scope file carrying
 *  anything else would stop every scope from loading. Returns the settings when
 *  they pass, else null with one error per problem. */
export function validateScopeSettings(raw: unknown): {
  settings: ScopeSettings | null;
  errors: string[];
} {
  const expected = SCOPE_SETTING_KEYS.join(", ");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { settings: null, errors: [`Scope settings must be an object naming ${expected}.`] };
  }
  const entries = raw as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(entries)) {
    if (!(SCOPE_SETTING_KEYS as readonly string[]).includes(key)) {
      errors.push(`Scope settings name unknown key "${key}" (expected ${expected}).`);
    }
  }
  const missing = SCOPE_SETTING_KEYS.filter((key) => entries[key] === undefined);
  if (missing.length > 0) {
    errors.push(`Scope settings are missing ${missing.join(", ")}. Name every setting.`);
  }
  for (const key of SCOPE_SETTING_KEYS) {
    const value = entries[key];
    if (value === undefined) continue;
    const allowed = key === "review_cap" ? ["adversarial", "advisory", "none"] : ["on", "off"];
    if (typeof value !== "string" || !allowed.includes(value)) {
      errors.push(`Scope setting ${key} must be one of: ${allowed.join(", ")} (got ${JSON.stringify(value)}).`);
    }
  }
  if (errors.length > 0) return { settings: null, errors };
  // Rebuilt in key order so the echo reads the same whatever order the proposal used.
  return {
    settings: Object.fromEntries(SCOPE_SETTING_KEYS.map((key) => [key, entries[key]])) as ScopeSettings,
    errors,
  };
}

/** A scope's settings as the runtime resolves them: a missing ceremony line
 *  is on, a missing review_cap is adversarial. Null for an unknown scope. */
export function scopeSettingsOf(scope: string): ScopeSettings | null {
  const meta = loadScopeMetadata()[scope];
  if (!meta) return null;
  return {
    sensors: meta.ceremony?.sensors ?? "on",
    learnings: meta.ceremony?.learnings ?? "on",
    summary_confirmation: meta.ceremony?.summary_confirmation ?? "on",
    plan_approval: meta.ceremony?.plan_approval ?? "on",
    collaborators: meta.ceremony?.collaborators ?? "on",
    review_cap: meta.reviewCap ?? "adversarial",
  };
}

/** What a custom plan starts from: the classic scope's Guard Policy and
 *  settings, the ceremony a person gets without composing, whichever stock
 *  scope the plan then runs on. Its stages stay the composer's own. Null when
 *  classic is not an enabled scope here. */
export function customPlanStart(): { guard_policy: GuardPolicy; scope_settings: ScopeSettings } | null {
  const settings = scopeSettingsOf("classic");
  if (settings === null) return null;
  return { guard_policy: scopeGuardPolicyDefault("classic"), scope_settings: settings };
}

/** What a matched plan starts from: its stock scope's own depth, Guard Policy
 *  and settings, read by the same resolvers the matched check and the
 *  creation diff use. Null for a scope that is not enabled here. */
export function matchedPlanStart(scope: string): MatchedPlanStart | null {
  const settings = scopeSettingsOf(scope);
  if (settings === null) return null;
  const depth = (loadScopeMapping()[scope]?.depth ?? "").toLowerCase();
  return {
    scope,
    ...(depth === "minimal" || depth === "standard" || depth === "comprehensive" ? { depth } : {}),
    guard_policy: scopeGuardPolicyDefault(scope),
    scope_settings: settings,
  };
}

/** The errors for a front/report proposal that names its routing. Either route
 *  requires the settings and a Guard Policy, so the gate never renders a row the
 *  validator did not check. A matched proposal writes no scope file: it keeps
 *  its stock scope's grid, and every setting it changes is applied to this
 *  piece of work at creation (a per-work review level replaces the scope's
 *  ceiling, so reviews can go either way). Only a Guard Policy below the stock
 *  default needs a custom scope, because a lowering is the person's to type;
 *  creation applies a stricter one. `matched` is null for `--custom`. */
export function composerProposalErrors(
  matched: string | null,
  given: { scopeSettings: boolean; guardPolicy: boolean },
  guardPolicy: GuardPolicy | null,
  nearest: ReadonlyArray<{ scope: string; diff: number; differs: string[] }>,
  settings: ScopeSettings | null = null,
): string[] {
  const route = matched === null ? "custom" : "matched";
  const errors: string[] = [];
  if (!given.scopeSettings) {
    errors.push(`A ${route} proposal must carry scopeSettings (${SCOPE_SETTING_KEYS.join(", ")}).`);
  }
  if (!given.guardPolicy) {
    errors.push(`A ${route} proposal must carry a Guard Policy (--guard-policy or a guardPolicy member).`);
  }
  if (matched === null) return errors;
  const entry = nearest.find((candidate) => candidate.scope === matched);
  if (entry === undefined) {
    errors.push(`--matched names "${matched}", which is not a stock scope.`);
    return errors;
  }
  if (entry.diff > 0) {
    errors.push(
      `A matched proposal carries stock scope "${matched}"'s grid verbatim; this grid differs on ${entry.differs.join(", ")}. ` +
        "Adopt the stock grid, or propose it as custom.",
    );
  }
  if (guardPolicy !== null) {
    // Creation applies a stricter value than the stock default; only a lower one needs a custom plan.
    const stockPolicy = scopeGuardPolicyDefault(matched);
    if (!guardPolicyAtLeast(guardPolicy, stockPolicy)) {
      errors.push(
        `Stock scope "${matched}" defaults Guard Policy to ${stockPolicy}, but the proposal shows ${guardPolicy}. ` +
          `Show ${stockPolicy}${stockPolicy === "strict" ? "" : " (or a stricter value, which creation applies)"}, or propose it as custom.`,
      );
    }
  }
  const planApproval = planApprovalLoweringError(matched, settings);
  if (planApproval !== null) errors.push(planApproval);
  return errors;
}

/**
 * Plan approval off where the plan's scope asks would be a creation flag, run
 * by the conductor, lowering the person's approval. Only the person turns it
 * off, so a proposal keeps the value of the scope it runs on (the matched
 * scope, or a custom plan's base).
 */
export function planApprovalLoweringError(scope: string, settings: ScopeSettings | null): string | null {
  if (settings?.plan_approval !== "off" || scopeSettingsOf(scope)?.plan_approval !== "on") return null;
  return `Stock scope "${scope}" asks the person to approve each code plan, but the proposal shows plan_approval off. ` +
    "Show on: only the person turns plan approval off, and their own words at the gate are recorded and " +
    "applied when the work is created.";
}

/** The settings a proposal changes from the stock scope it runs on (its
 *  matched scope, or a custom plan's base), as typed values applied to this
 *  piece of work at creation: each ceremony that differs, and `review` when the
 *  review level differs in either direction. Empty when the proposal keeps the
 *  stock values. Guard Policy keeps its own creation rule. */
export function creationSettingsFor(stockScope: string, settings: ScopeSettings): SettingsChanges {
  const stock = scopeSettingsOf(stockScope);
  if (stock === null) return {};
  const changes: SettingsChanges = {};
  for (const key of CEREMONY_KEYS) {
    if (settings[key] !== stock[key]) changes[key] = settings[key];
  }
  if (settings.review_cap !== stock.review_cap) changes.review = settings.review_cap;
  return changes;
}

/** The stock scope a custom plan runs on when the person approves it without
 *  saving it as a scope, and the stage changes that turn its grid into the
 *  plan. It is the nearest stock scope whose Guard Policy default is the plan's
 *  or lower, so creation carries that value without lowering anything: it records
 *  the base's own default or raises it; any stock scope serves a strict plan. The base
 *  must also add nothing the gate does not show: no walking-skeleton checkpoint,
 *  and no test strategy other than the plan's `depth`, so tests follow that
 *  depth. A new project's plan runs on a scope meant for new work when one
 *  qualifies, so the work is not labelled a bug fix; otherwise on the nearest
 *  that does. Null, with the reason, when none
 *  qualifies or the plan changes an initialization stage. */
export function customPlanBase(
  grid: Record<string, string>,
  guardPolicy: GuardPolicy,
  nearest: ReadonlyArray<{ scope: string; diff: number; differs: string[] }>,
  depth?: string,
  projectType?: "brownfield" | "greenfield",
): { scope: string; changes: PlanChanges } | { error: string } {
  const init = loadGraph()
    .filter((s) => s.phase === "initialization" && grid[s.slug] !== "EXECUTE")
    .map((s) => s.slug);
  if (init.length > 0) {
    return { error: `A plan cannot skip initialization stages (${init.join(", ")}); they always run.` };
  }
  const mapping = loadScopeMapping();
  const addsNothing = (scope: string): boolean => {
    const testStrategy = mapping[scope]?.testStrategy?.toLowerCase();
    return mapping[scope]?.skeleton !== true &&
      (testStrategy === undefined || testStrategy === depth?.toLowerCase());
  };
  const qualifies = (scope: string): boolean =>
    guardPolicyAtLeast(guardPolicy, scopeGuardPolicyDefault(scope)) && addsNothing(scope);
  const fitsNewWork = (scope: string): boolean => projectType !== "greenfield" || mapping[scope]?.existingCode !== true;
  const base = nearest.find((candidate) => qualifies(candidate.scope) && fitsNewWork(candidate.scope)) ??
    nearest.find((candidate) => qualifies(candidate.scope));
  if (base === undefined) {
    return {
      error:
        `No stock scope here defaults Guard Policy to ${guardPolicy} or lower without a walking skeleton or a test strategy other than the plan's depth, ` +
        "so a plan for this piece of work cannot carry it. Propose strict, or a value at or above such a stock scope's default.",
    };
  }
  const stages = loadScopeGrid()[base.scope]?.stages ?? {};
  return { scope: base.scope, changes: planChangesBetween(stages, grid) };
}

/** Advisories for `on` settings a kill switch forces off here. The scope stores
 *  the value, but the ceremony stays off wherever the switch is set, so the gate
 *  must not present it as running. */
export function killSwitchAdvisories(
  settings: ScopeSettings,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return CEREMONY_KEYS.filter(
    (key) => settings[key] === "on" && resolveProjectFlag(CEREMONY_ENV[key], env) === "1",
  ).map(
    (key) =>
      `${key} is on in these settings, but ${CEREMONY_ENV[key]} forces it off on this machine; ` +
      "the scope still stores on, and the ceremony runs once that switch is cleared.",
  );
}

/** Every plan's hints, lowercased, each with the plans that have it, sorted:
 *  the one comparison behind keywordCollisions and doctor's Keyword overlap
 *  row (case-insensitive exact equality, as scope save lowercases a hint). */
export function hintHolders(): Map<string, string[]> {
  const holders = new Map<string, string[]>();
  for (const [scope, def] of Object.entries(loadScopeMapping())) {
    for (const kw of def.keywords ?? []) {
      const list = holders.get(kw.toLowerCase()) ?? [];
      if (!list.includes(scope)) list.push(scope);
      holders.set(kw.toLowerCase(), list);
    }
  }
  for (const list of holders.values()) list.sort();
  return holders;
}

/** Check proposed (granted-at-the-gate) keywords against the keywords the
 *  existing scopes already have - the same loadScopeMapping data the plan
 *  proposal step lists as each plan's hints for the agent to weigh. Nothing
 *  picks a plan by a hint any more, so a shared one is a note naming the other
 *  plans, never a refusal: one line per shared hint. */
export function keywordCollisions(granted: string[]): string[] {
  const all = hintHolders();
  const notes: string[] = [];
  for (const kw of granted) {
    const holders = all.get(kw.toLowerCase()) ?? [];
    if (holders.length === 1) {
      notes.push(`The hint "${kw}" is also ${holders[0]}'s; the plan proposal lists it under both.`);
    } else if (holders.length > 1) {
      const named = `${holders.slice(0, -1).join(", ")} and ${holders[holders.length - 1]}`;
      notes.push(`The hint "${kw}" is also a hint of ${named}; the plan proposal lists it under each.`);
    }
  }
  return notes;
}

/** Union of produces[] and optional_produces[] across all stages. */
export function artifactsRegistryFor(stages: readonly GraphStage[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stage of stages) {
    for (const name of stage.produces ?? []) {
      names.add(name);
    }
    for (const name of stage.optional_produces ?? []) {
      names.add(name);
    }
  }
  return names;
}

export function artifactsRegistry(): ReadonlySet<string> {
  if (!_artifactsRegistry) {
    _artifactsRegistry = artifactsRegistryFor(loadGraph());
  }
  return _artifactsRegistry;
}

// --- Designer export ---
//
// Raw, unversioned bundle of graph + scopes + artifacts + agents.
// Consumed by the visual workflow designer when that ships. No --format
// flag, no version envelope, no schema chapter — the bundle is a data
// snapshot, not a stable contract. The designer-v1 schema lands when
// the consumer spec materialises. Reshapes with its inputs (future
// stage renumbering, new phase sub-stages) — releases that change the
// underlying YAML regenerate the golden fixture at
// tests/fixtures/designer-export/export.json in the same commit, identical
// pattern to `compile` regenerating stage-graph.json.

interface ExportBundle {
  stages: GraphStage[];
  scopes: Record<string, ScopeDefinition>;
  artifacts: string[];
  agents: AgentMetadata[];
}

const TOP_EXPORT_ORDER = ["stages", "scopes", "artifacts", "agents"] as const;
const AGENT_FIELD_ORDER = ["slug", "display_name", "examples"] as const;

/** Union the live graph + scopes + artifacts + agents into a single
 *  object. Pure — no I/O beyond what the underlying loaders already do.
 *  Stages and scopes pass through in file-insertion order from their JSON
 *  sources; artifacts are alphabetically sorted; agents are pre-sorted by
 *  slug in loadAgents(). */
export function exportBundle(): ExportBundle {
  return {
    stages: loadGraph(),
    scopes: loadScopeMapping(),
    artifacts: [...artifactsRegistry()].sort(),
    agents: loadAgents(),
  };
}

/** Canonical JSON emitter for the designer export. Mirrors
 *  canonicalStageGraphJson's pinned-key-order discipline so the golden
 *  fixture at tests/fixtures/designer-export/export.json survives any runtime
 *  change to JS property iteration order. Pins top-level keys via
 *  TOP_EXPORT_ORDER, stage fields via FIELD_ORDER (reused), agent fields
 *  via AGENT_FIELD_ORDER. scopes values are primitive-valued records from
 *  loadScopeMapping() — JSON.stringify preserves insertion order for
 *  string keys per ECMAScript spec, so no per-scope rebuild is needed. */
export function canonicalExportJson(b: ExportBundle): string {
  const orderedStages = b.stages.map((s) => {
    const out: Record<string, unknown> = {};
    for (const key of FIELD_ORDER) {
      const v: unknown = s[key as keyof GraphStage];
      if (v === undefined) continue;
      out[key] = v;
    }
    return out;
  });
  const orderedAgents = b.agents.map((a) => {
    const out: Record<string, unknown> = {};
    for (const key of AGENT_FIELD_ORDER) {
      const v: unknown = a[key as keyof AgentMetadata];
      if (v === undefined) continue;
      out[key] = v;
    }
    return out;
  });
  const ordered: Record<string, unknown> = {};
  for (const key of TOP_EXPORT_ORDER) {
    if (key === "stages") ordered[key] = orderedStages;
    else if (key === "agents") ordered[key] = orderedAgents;
    else ordered[key] = b[key];
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

// --- Compile ---

/** Canonical JSON emitter. The ONLY place that writes stage-graph.json
 *  bytes. Pinning the emitter in one function makes `compile --check`
 *  byte-compare robust — formatter drift is impossible when there's
 *  exactly one writer. */
export function canonicalStageGraphJson(stages: GraphStage[]): string {
  // Build each object with pinned key order so JSON.stringify emits
  // keys in the canonical order regardless of construction order.
  const ordered = stages.map((s) => {
    const out: Record<string, unknown> = {};
    for (const key of FIELD_ORDER) {
      const v: unknown = s[key as keyof GraphStage];
      if (v === undefined) continue;
      out[key] = v;
    }
    return out;
  });
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

// --- Scope grid (the transpose) ---
//
// The compiled scope-grid.json is the EXECUTE/SKIP matrix, derived by
// transposing each stage's `scopes:` membership list. It is a PURE
// transpose — no graph-closure, no predicate. Shape is
// `{ <scope>: { stages: { <slug>: "EXECUTE" | "SKIP" } } }`, exactly the
// `.stages` half of the legacy scope-mapping.json so the runtime
// consumers that read `mapping[scope].stages` stay byte-for-byte
// unchanged. The scope-prose metadata (depth/keywords/description) lives
// in `.claude/scopes/aidlc-<name>.md`, not here.

export interface ScopeGrid {
  [scope: string]: { stages: Record<string, "EXECUTE" | "SKIP"> };
}

/** Transpose the per-stage `scopes:` lists into the EXECUTE/SKIP grid.
 *  Scope columns = the sorted union of every name any stage declares.
 *  Slug rows = stage order (the array passed in — already numeric-sorted
 *  by compileStageGraph). A stage that names a scope is EXECUTE under it;
 *  every other scope/stage cell is SKIP. Pure — no I/O. */
export function transposeScopeGrid(
  stages: GraphStage[],
  allowedScopes?: ReadonlySet<string>,
): ScopeGrid {
  const scopeNames = new Set<string>();
  for (const s of stages) {
    for (const name of s.scopes ?? []) {
      if (allowedScopes === undefined || allowedScopes.has(name)) scopeNames.add(name);
    }
  }
  if (allowedScopes !== undefined) {
    for (const name of allowedScopes) scopeNames.add(name);
  }
  const grid: ScopeGrid = {};
  for (const scope of [...scopeNames].sort()) {
    grid[scope] = { stages: scopeGridStages(stages, scope) };
  }
  return grid;
}

/** Canonical JSON emitter for the scope grid. The ONLY place that writes
 *  scope-grid.json bytes — same sole-writer discipline as
 *  canonicalStageGraphJson, so `compile --check` byte-compares are robust.
 *  Scopes are emitted in sorted order (transposeScopeGrid already sorts);
 *  per-scope stage keys follow the stages array's numeric order. */
export function canonicalScopeGridJson(grid: ScopeGrid): string {
  return `${JSON.stringify(grid, null, 2)}\n`;
}

/** Fold COMPOSED-scope entries from the on-disk grid into a freshly
 *  transposed one. The transpose derives only the stock scopes (those a
 *  stage's `scopes:` frontmatter names); a composed scope's grid entry is
 *  appended at approval time by the composer and has no frontmatter
 *  producer, so a bare re-transpose would silently drop it — and with the
 *  scope's `.md` still present the name stays "valid" and resolves as
 *  all-SKIP, an emptied plan with no diagnostic. Any on-disk entry whose
 *  scope name the transpose does not produce survives the recompile; keys
 *  re-sort so the canonical emitter stays deterministic. Unparseable or
 *  malformed on-disk grids contribute nothing (fresh wins). When
 *  `preserveNames` is supplied, an orphan grid column with no matching scope
 *  identity file is dropped rather than mistaken for a composed scope. */
export function mergeComposedScopes(
  fresh: ScopeGrid,
  onDiskJson: string | null,
  preserveNames?: ReadonlySet<string>,
): ScopeGrid {
  if (!onDiskJson) return fresh;
  let onDisk: unknown;
  try {
    onDisk = JSON.parse(onDiskJson);
  } catch {
    return fresh;
  }
  if (typeof onDisk !== "object" || onDisk === null || Array.isArray(onDisk)) return fresh;
  const merged: ScopeGrid = { ...fresh };
  for (const [name, entry] of Object.entries(onDisk as Record<string, unknown>)) {
    if (name in merged) continue;
    if (preserveNames !== undefined && !preserveNames.has(name)) continue;
    if (
      typeof entry === "object" && entry !== null && !Array.isArray(entry) &&
      typeof (entry as { stages?: unknown }).stages === "object"
    ) {
      merged[name] = entry as ScopeGrid[string];
    }
  }
  const sorted: ScopeGrid = {};
  for (const k of Object.keys(merged).sort()) sorted[k] = merged[k];
  return sorted;
}

function composedScopeNames(
  onDiskJson: string | null,
  stockScopeNames: ReadonlySet<string>,
): ReadonlySet<string> {
  if (!onDiskJson) return new Set();
  let onDisk: unknown;
  try {
    onDisk = JSON.parse(onDiskJson);
  } catch {
    return new Set();
  }
  if (typeof onDisk !== "object" || onDisk === null || Array.isArray(onDisk)) {
    return new Set();
  }
  return new Set(
    Object.keys(onDisk as Record<string, unknown>)
      .filter((name) => !stockScopeNames.has(name))
      .sort(),
  );
}

/** Resolve the fold-back source for a compile: which composed scopes survive the
 *  re-transpose, and the grid JSON their columns come from.
 *
 *  Two sources, in priority order:
 *    1. `aidlc/scopes/` RECORDS — the durable, harness-neutral source of record.
 *       These win, because the harness grid is a projection of them.
 *    2. The on-disk `scope-grid.json` — the MIGRATION fallback, for an install
 *       whose scope was composed before records existed. `syncComposedScopes`
 *       back-fills a record for each of these after the compile, so the fallback
 *       is a one-time bridge rather than a permanent second source of truth.
 *
 *  Both are gated on an installed scope identity file: a grid column with no
 *  `.md` is an orphan, not a composed scope, and must not be resurrected.
 *  `recordNames` is reported separately so the caller can tell which names still
 *  need a record written. */
export function composedFoldBack(
  records: Record<string, ComposedScopeRecord>,
  onDiskJson: string | null,
  stockScopeNames: ReadonlySet<string>,
  installedScopeNames: ReadonlySet<string>,
): {
  json: string;
  names: ReadonlySet<string>;
  recordNames: ReadonlySet<string>;
  gridOnlyNames: ReadonlySet<string>;
} {
  const recordNames = new Set(
    Object.keys(records)
      .filter((name) => !stockScopeNames.has(name) && installedScopeNames.has(name))
      .sort(),
  );
  const gridOnlyNames = new Set(
    [...composedScopeNames(onDiskJson, stockScopeNames)].filter(
      (name) => isScopeName(name) && installedScopeNames.has(name) && !recordNames.has(name),
    ),
  );
  let onDisk: Record<string, unknown> = {};
  if (onDiskJson) {
    try {
      const parsed: unknown = JSON.parse(onDiskJson);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        onDisk = parsed as Record<string, unknown>;
      }
    } catch {
      /* malformed on-disk grid contributes nothing; records still fold */
    }
  }
  const merged: ScopeGrid = {};
  for (const name of [...gridOnlyNames].sort()) {
    const entry = onDisk[name];
    if (
      typeof entry === "object" && entry !== null && !Array.isArray(entry) &&
      typeof (entry as { stages?: unknown }).stages === "object"
    ) {
      merged[name] = entry as ScopeGrid[string];
    }
  }
  for (const name of recordNames) merged[name] = { stages: records[name].stages };
  const sorted: ScopeGrid = {};
  for (const k of Object.keys(merged).sort()) sorted[k] = merged[k];
  return {
    json: JSON.stringify(sorted),
    names: new Set([...recordNames, ...gridOnlyNames].sort()),
    recordNames,
    gridOnlyNames,
  };
}

function stageDeclaredScopeNames(stages: readonly Pick<GraphStage, "scopes">[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stage of stages) {
    for (const name of stage.scopes ?? []) names.add(name);
  }
  return names;
}

function filterScopeGrid(
  grid: ScopeGrid,
  allowedScopes: ReadonlySet<string> | null,
  exemptScopes: ReadonlySet<string> = new Set(),
): ScopeGrid {
  if (allowedScopes === null) return grid;
  const filtered: ScopeGrid = {};
  for (const scope of Object.keys(grid).sort()) {
    if (allowedScopes.has(scope) || exemptScopes.has(scope)) filtered[scope] = grid[scope];
  }
  return filtered;
}

function enabledScopeNames(): ReadonlySet<string> | null {
  if (pluginsEnabled() === null) return null;
  return new Set(Object.keys(loadScopeMetadata()).sort());
}

// The order the work runs the stages in: number order, except that a phase's
// per-Unit stages run as one block where its first per-Unit stage stands. Each
// Unit walks the block, and the stages that run once per intent come after it.
// Numbers are pinned and a plugin's new stage is numbered past its phase's
// highest, so a plugin's per-Unit stage can be numbered after Build and Test;
// it still runs with its Unit. compileStageGraph writes stage-graph.json in this
// order and refuses a requires_stage edge it would break.
export function stageRouteOrder<T extends { slug: string; number: string; phase: string; for_each?: string }>(
  stages: readonly T[],
): T[] {
  const byNumber = [...stages].sort((a, b) => numericStageOrder(a.number, b.number));
  const routed: T[] = [];
  for (const stage of byNumber) {
    if (routed.includes(stage)) continue;
    if (!isPerUnitStage(stage)) routed.push(stage);
    else routed.push(...byNumber.filter((other) => other.phase === stage.phase && isPerUnitStage(other)));
  }
  return routed;
}

/** Parse a numeric stage identifier like "3.5" into a tuple [phase, index]
 *  for total-ordering comparison. Returns negative, zero, or positive. */
export function numericStageOrder(a: string, b: string): number {
  const [aP, aI] = a.split(".").map((x) => parseInt(x, 10));
  const [bP, bI] = b.split(".").map((x) => parseInt(x, 10));
  if (aP !== bP) return aP - bP;
  return aI - bI;
}

/** Two-direction drift between the on-disk stage `.md` files and the compiled
 *  stage-graph.json. Pure set-difference over slugs, no YAML parse, no graph
 *  rebuild, so it is cheap enough to run on the session-start hot path.
 *
 *  - `missingFiles`: graph->disk. A slug in stage-graph.json with no matching
 *    `<phase>/<slug>.md` on disk, a real runtime breakage (the conductor is
 *    handed a path to a file that does not exist). The doctor reports it as a
 *    hard fail.
 *  - `uncompiledStages`: disk->graph. A `<phase>/<slug>.md` whose slug is absent
 *    from the compiled graph, the issue #364 case. The runtime resolves stages
 *    from the compiled graph only (loadGraph), so this file is silently never
 *    executed until `aidlc-graph compile` regenerates the graph. Advisory: the
 *    file is inert, not corrupt, and recompiling is a deliberate authoring act.
 *  - `graphCount`: how many slugs the compiled graph holds. Returned here so a
 *    caller (the doctor) can label the in-sync case without a second
 *    loadStageGraph() call.
 *
 *  Honours the AIDLC_STAGES_DIR (stagesDir) and AIDLC_STAGE_GRAPH
 *  (loadStageGraph) seams so a test can point both sources at a temp tree. */
export function stageGraphDrift(): {
  missingFiles: string[];
  uncompiledStages: string[];
  graphCount: number;
} {
  const graphSlugs = new Set(loadStageGraphAll().map((s) => s.slug));
  const diskSlugs = new Set<string>();
  const root = stagesDir();
  for (const phase of PHASES) {
    const dir = join(root, phase);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".md")) diskSlugs.add(f.replace(/\.md$/, ""));
    }
  }
  return {
    missingFiles: [...graphSlugs].filter((s) => !diskSlugs.has(s)).sort(),
    uncompiledStages: [...diskSlugs].filter((s) => !graphSlugs.has(s)).sort(),
    graphCount: graphSlugs.size,
  };
}

/** The project's rule files (the default space's, as a compile in the project
 *  reads them) that an enabled stage of the compiled graph should be handed
 *  and is not, each with how many stages miss it. Read only. One-way: a file
 *  the graph names and the project does not hold is not reported. */
export function ruleFilesNotHanded(): Array<{ path: string; stages: number }> {
  const rules = loadRules();
  const missing = new Map<string, number>();
  for (const stage of loadGraph()) {
    const handed = new Set((stage.rules_in_context ?? []).map((rule) => rule.path));
    for (const rule of resolveRulesForStage(stage, rules)) {
      if (!handed.has(rule.path)) missing.set(rule.path, (missing.get(rule.path) ?? 0) + 1);
    }
  }
  return [...missing].map(([path, stages]) => ({ path, stages }));
}

/** The first piece of work has just put the team's rule files in the project:
 *  when a stage of the graph the work reads is not handed one of the project's
 *  rule files, compile it again, as `graph compile` does. The caller holds the
 *  workspace lock. A graph that is not the project's own, a rule file the
 *  compile refuses, or a failed compile leaves the graph as it is. */
export function recompileForRuleFiles(projectDir: string): void {
  try {
    if (resolve(stageGraphPath()) !== resolve(mutableStageGraphPath(projectDir))) return;
    if (ruleFilesNotHanded().length === 0) return;
    writeCompiledGraphLocked(projectDir);
  } catch {
    // The graph stays as it was.
  } finally {
    __resetGraphCache();
  }
}

/** Default display name for an auto-seeded stage: title-cased slug
 *  ("my-custom-stage" -> "My Custom Stage"). A one-time default only,
 *  compile pins it into stage-graph.json, so an author can refine the name
 *  there afterwards (e.g. "NFR Requirements") and the next compile keeps it. */
function titleCaseSlug(slug: string): string {
  return slug
    .split("-")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

function stagePluginOwner(stage: Pick<GraphStage, "plugin">): string {
  return stage.plugin ?? "aidlc";
}

function applyPluginSelection(stages: GraphStage[]): void {
  for (const stage of stages) {
    delete stage.enabled;
    if (!stageEnabledBySelection(stage)) stage.enabled = false;
  }
}

function validateSelectionClosure(stages: GraphStage[]): void {
  const producersByArtifact = new Map<string, GraphStage[]>();
  for (const stage of stages) {
    for (const artifact of [...(stage.produces ?? []), ...(stage.optional_produces ?? [])]) {
      const producers = producersByArtifact.get(artifact) ?? [];
      producers.push(stage);
      producersByArtifact.set(artifact, producers);
    }
  }

  for (const stage of stages.filter((s) => s.enabled !== false)) {
    for (const consume of stage.consumes ?? []) {
      if (!consume.required) continue;
      const producers = producersByArtifact.get(consume.artifact) ?? [];
      if (producers.length === 0) continue;
      const enabledProducers = producers.filter((p) => p.enabled !== false);
      if (enabledProducers.length > 0) continue;
      const producerList = producers
        .map((p) => `${p.slug} (${stagePluginOwner(p)})`)
        .sort()
        .join(", ");
      const disabledPlugins = [...new Set(producers.map(stagePluginOwner))].sort();
      throw new Error(
        `Plugin selection closure failed: enabled stage "${stage.slug}" consumes required artifact "${consume.artifact}", ` +
          `but its only producer(s) are disabled: ${producerList}. ` +
          `Enable plugin(s) ${disabledPlugins.join(", ")} or disable the consuming stage.`
      );
    }
  }
}

/** Enabled stages whose requires_stage points at a selection-disabled stage.
 *  NOT part of the closure ERROR: an ordering edge to a never-running stage is
 *  vacuous (topoSort ignores edges outside the enabled subset), and the shipped
 *  plugin-only flow legitimately runs plugin stages whose requires_stage names
 *  core stages. But the silently-dropped edge is worth surfacing - doctor
 *  reports these as an advisory so a surprising walk order is explainable. */
export function selectionDroppedOrderingEdges(
  stages: Array<{ slug: string; plugin?: string; enabled?: boolean; requires_stage?: string[] }>,
): string[] {
  const bySlug = new Map(stages.map((s) => [s.slug, s]));
  const dropped: string[] = [];
  for (const stage of stages.filter((s) => s.enabled !== false)) {
    for (const dep of stage.requires_stage ?? []) {
      const depStage = bySlug.get(dep);
      if (depStage?.enabled !== false) continue;
      dropped.push(`${stage.slug} requires ${dep} (${stagePluginOwner(depStage)}, disabled)`);
    }
  }
  return dropped.sort();
}

/** Regenerate stage-graph.json from the YAML stage files.
 *  Preserves pinned rows from an installed graph when present; a clean source
 *  build derives core ordering and display names from stage frontmatter.
 *  Asserts the
 *  edge-local invariant: every requires_stage edge points from a
 *  higher-numbered stage to a lower-numbered one. Also transposes each
 *  stage's `scopes:` into the compiled scope-grid.json (gridJson) — both
 *  artifacts derive from the same in-memory stages, so a single compile
 *  keeps stage-graph.json and scope-grid.json in lockstep. */
export function compileStageGraph(options: { teamFolders?: readonly string[] } = {}): {
  json: string;
  gridJson: string;
  stages: GraphStage[];
  /** Which composed scopes the emitted grid carries, split by the source they
   *  folded back from. `gridOnlyNames` are the ones still lacking a durable
   *  `aidlc/scopes/` record — the write side back-fills exactly those. */
  composedScopes: {
    names: ReadonlySet<string>;
    recordNames: ReadonlySet<string>;
    gridOnlyNames: ReadonlySet<string>;
  };
} {
  // Load selected scope metadata up front so scope authoring invariants, such
  // as a single enabled freeform default, fail during compile.
  loadScopeMetadata();

  // Harvest number + name mappings from existing JSON. A slug already in the
  // JSON keeps its pinned row; a NEW slug is auto-seeded below, with an
  // authored name override when present.
  // A source checkout has no compiled graph until packaging materializes one.
  // Installed runtimes still preserve their pinned rows (including plugin
  // stages), while a clean package build derives the core graph from YAML.
  const existing = existsSync(stageGraphPath()) ? loadStageGraphAll() : [];
  const numberBySlug = new Map(existing.map((s) => [s.slug, s.number]));
  const nameBySlug = new Map(existing.map((s) => [s.slug, s.name]));

  // Highest index already used in each phase (keyed by numeric prefix),
  // so a new stage in that phase gets the next free index. Seeded from the
  // existing JSON, then bumped as new stages in the same phase are seeded
  // within this compile, so adding several new stages to one phase at once
  // assigns distinct, contiguous indices rather than colliding.
  const maxIndexByPhasePrefix = new Map<number, number>();
  for (const s of existing) {
    const [prefix, index] = s.number.split(".").map((n) => parseInt(n, 10));
    if (!Number.isFinite(prefix) || !Number.isFinite(index)) continue;
    maxIndexByPhasePrefix.set(
      prefix,
      Math.max(maxIndexByPhasePrefix.get(prefix) ?? 0, index)
    );
  }
  const stages: GraphStage[] = [];
  // NEW slugs (no pinned row yet), grouped by phase prefix for the
  // topological number seed after the walk.
  type NewStageSeed = { data: StageFrontmatter; phase: string; prefix: number; name: string };
  const newByPrefix = new Map<number, NewStageSeed[]>();
  // Track slug-to-first-file so duplicate-slug errors name both files.
  const slugToFile = new Map<string, string>();
  type StageDeclaration = { file: string; slug: string };
  const artifactProducers = new Map<string, StageDeclaration[]>();
  const artifactConsumers = new Map<string, StageDeclaration[]>();

  // Known agent slugs (the `name:` field of each .claude/agents/*.md), passed
  // to validateStageFrontmatter so a stage referencing a lead_agent or
  // support_agent with no matching agent file fails the compile loudly rather
  // than surfacing at runtime as a "subagent not registered" Task error.
  // Hoisted once: loadAgents() is memoised, but the .map is per-call.
  const knownAgents = loadAgents().map((a) => a.slug);

  const stagesRoot = stagesDir();
  for (const phase of readdirSync(stagesRoot)) {
    const pdir = join(stagesRoot, phase);
    if (!statSync(pdir).isDirectory()) continue;
    for (const f of readdirSync(pdir).filter((f) => f.endsWith(".md")).sort()) {
      const filePath = join(pdir, f);
      const raw = readFileSync(filePath, "utf-8");

      // Wrap parse in filename context — parseStageFrontmatter's default
      // error messages don't include the file path, which makes debugging
      // a bad YAML edit across 31 stage files painful.
      let parsed: Record<string, unknown>;
      try {
        parsed = parseStageFrontmatter(raw) as Record<string, unknown>;
      } catch (err) {
        throw new Error(`${filePath}: ${errorMessage(err)}`);
      }

      // Validate frontmatter against stage-schema.ts before extracting fields
      // — the validator returns a typed StageFrontmatter, so subsequent reads
      // (slug, phase, etc.) need no casts. Catches missing required fields
      // (e.g., execution: undefined would silently drop from the emitted JSON
      // via canonicalStageGraphJson's undefined skip). Passing knownAgents
      // activates the agent-registration cross-check (Rule 9): an unknown
      // lead_agent / support_agent fails here, not at runtime.
      const validation = validateStageFrontmatter(parsed, { agents: knownAgents });
      if (!validation.valid) {
        throw new Error(
          `${filePath}: schema validation failed: ${validation.errors.join("; ")}`
        );
      }
      const slug = validation.data.slug;
      const plugin = validation.data.plugin;
      if (plugin !== undefined) {
        if (plugin === "aidlc") {
          throw new Error(
            `${filePath}: stage "${slug}" declares plugin "aidlc"; omit plugin for core stages.`
          );
        }
        // `aidlc-` is core's namespace: runner dirs are `aidlc-<slug>` for core
        // but the bare slug for plugin stages, so a plugin named `aidlc-<x>`
        // generates runner paths identical to core's and silently clobbers them
        // (/aidlc-<x>-... routes to the wrong stage).
        if (plugin.startsWith("aidlc-")) {
          throw new Error(
            `${filePath}: stage "${slug}" declares plugin "${plugin}"; the "aidlc-" prefix is reserved for core (a plugin named aidlc-<x> collides with core runner paths). Rename the plugin.`
          );
        }
        if (!slug.startsWith(`${plugin}-`)) {
          throw new Error(
            `${filePath}: stage "${slug}" declares plugin "${plugin}", but plugin-owned stage slugs must start with "${plugin}-". Rename the slug or fix the plugin field.`
          );
        }
      }

      const filenameStem = basename(filePath, ".md");
      if (filenameStem !== slug) {
        throw new Error(
          `${filePath}: stage filename stem "${filenameStem}" does not match frontmatter slug "${slug}". Rename the file or fix the slug.`
        );
      }

      // Duplicate-slug guard: two YAML files claiming the same slug would
      // silently produce a corrupt graph (two rows, findStageBySlug returns
      // only the first). Catch it loud and name both files.
      const previousFile = slugToFile.get(slug);
      if (previousFile) {
        throw new Error(
          `Duplicate stage slug "${slug}" in ${filePath} - already declared ` +
            `in ${previousFile}. Rename one of them.`
        );
      }
      slugToFile.set(slug, filePath);

      const declaration = { file: filePath, slug };
      // Match producersOf(): required and optional outputs share one artifact
      // producer namespace. Set semantics avoid counting one stage twice if an
      // author repeats a name across both lists.
      for (const artifact of new Set([
        ...(validation.data.produces ?? []),
        ...(validation.data.optional_produces ?? []),
      ])) {
        const producers = artifactProducers.get(artifact) ?? [];
        producers.push(declaration);
        artifactProducers.set(artifact, producers);
      }
      for (const artifact of new Set(
        (validation.data.consumes ?? []).map((consume) => consume.artifact),
      )) {
        const consumers = artifactConsumers.get(artifact) ?? [];
        consumers.push(declaration);
        artifactConsumers.set(artifact, consumers);
      }

      // Existing slug -> keep its pinned number + name (the "computed once,
      // stable thereafter" contract; a pinned row missing only its name
      // seeds the name inline). New slug -> DEFER numbering to the per-phase
      // topological seed after the file walk (below): with several new
      // stages arriving in one compile (a multi-stage plugin), numbering
      // them in file-walk (alphabetical) order can contradict their own
      // requires_stage edges and fail the lower-numbered-dependency
      // invariant, so the batch is ordered by its edges first.
      const prefix = PHASES.indexOf(phase as Phase);
      if (prefix < 0) {
        // A stage directory whose name is not one of the five canonical
        // phases can't be placed on the numeric spine, fail loud rather
        // than invent a prefix.
        throw new Error(
          `Stage "${slug}" (${filePath}) is in an unknown phase directory ` +
            `"${phase}". Stage phase directories must be one of: ${PHASES.join(", ")}.`
        );
      }
      const number = numberBySlug.get(slug);
      const name =
        nameBySlug.get(slug) ?? validation.data.name ?? titleCaseSlug(slug);
      if (number) {
        stages.push(buildGraphStage(validation.data, phase, number, name));
      } else {
        newByPrefix.get(prefix)?.push({ data: validation.data, phase, prefix, name }) ??
          newByPrefix.set(prefix, [{ data: validation.data, phase, prefix, name }]);
      }
    }
  }

  for (const [artifact, producers] of artifactProducers) {
    if (producers.length < 2) continue;
    const consumer = artifactConsumers.get(artifact)?.[0];
    if (!consumer) continue;

    // Shared artifact names are legal when unconsumed: traceability is
    // produced by nine stages and consumed by none, so only consumed names
    // require a unique producer.
    const producerList = producers
      .map(({ file, slug }) => `${file} (stage "${slug}")`)
      .join(", ");
    throw new Error(
      `Duplicate producers for consumed artifact "${artifact}" in ${producerList} - ` +
        `consumed by stage "${consumer.slug}" in ${consumer.file}. ` +
        `Rename one produced artifact or update the consumer.`
    );
  }

  // Per-phase topological seed for NEW slugs. Numbers are assigned by the
  // ENGINE, never claimed by authors: within one phase's batch of new
  // stages, order by the batch's own requires_stage edges (Kahn), breaking
  // ties among independent stages by the authored `number:` hint (a
  // relative-ordering hint only — its absolute value is never used) and
  // then slug; assign next-free contiguous indices in that order. Edges to
  // stages OUTSIDE the batch need no handling here: an already-pinned
  // same-phase dependency is lower-numbered by construction (new indices
  // start past the phase max), and cross-phase edges are ordered by the
  // phase prefix — the edge-local invariant below still backstops all of
  // it. Uncoordinated plugins therefore cannot collide on numbers, and a
  // batch whose file order contradicts its flow order still seeds validly.
  for (const prefix of [...newByPrefix.keys()].sort((a, b) => a - b)) {
    const batch = newByPrefix.get(prefix)!;
    const inBatch = new Map(batch.map((e) => [e.data.slug, e]));
    // Dedupe each stage's edges: the decrement below fires once per
    // dependent, so a duplicated requires_stage entry would strand the
    // stage at indegree > 0 and misreport a copy-paste duplicate as a
    // cycle (the schema shape-checks the list but does not dedupe it).
    const indegree = new Map(batch.map((e) => [e.data.slug, 0]));
    for (const e of batch) {
      for (const dep of new Set(e.data.requires_stage ?? [])) {
        if (inBatch.has(dep)) indegree.set(e.data.slug, (indegree.get(e.data.slug) ?? 0) + 1);
      }
    }
    const hint = (e: NewStageSeed): number => {
      const authored = e.data.number;
      if (!authored) return Number.POSITIVE_INFINITY;
      const idx = parseInt(authored.split(".")[1], 10);
      return Number.isFinite(idx) ? idx : Number.POSITIVE_INFINITY;
    };
    const byHintThenSlug = (a: NewStageSeed, b: NewStageSeed): number =>
      hint(a) - hint(b) || a.data.slug.localeCompare(b.data.slug);
    const ready = batch.filter((e) => indegree.get(e.data.slug) === 0).sort(byHintThenSlug);
    const seeded: NewStageSeed[] = [];
    while (ready.length > 0) {
      const e = ready.shift()!;
      seeded.push(e);
      for (const other of batch) {
        if (!(other.data.requires_stage ?? []).includes(e.data.slug)) continue;
        const d = (indegree.get(other.data.slug) ?? 0) - 1;
        indegree.set(other.data.slug, d);
        if (d === 0) {
          ready.push(other);
          ready.sort(byHintThenSlug);
        }
      }
    }
    if (seeded.length < batch.length) {
      // The unseeded set = the cycle's members plus anything downstream of
      // them, so name it "stuck", not "the cycle" — a stage can appear here
      // solely because its dependency is cyclic.
      const stuck = batch.filter((e) => !seeded.includes(e)).map((e) => e.data.slug);
      throw new Error(
        `Cannot seed stage numbers for phase "${batch[0].phase}": ` +
          `requires_stage cycle among new stages (stuck: ${stuck.join(", ")}). Break the cycle.`
      );
    }
    for (const e of seeded) {
      const nextIndex = (maxIndexByPhasePrefix.get(prefix) ?? 0) + 1;
      maxIndexByPhasePrefix.set(prefix, nextIndex);
      stages.push(buildGraphStage(e.data, e.phase, `${prefix}.${nextIndex}`, e.name));
    }
  }

  // Run order (stageRouteOrder): numeric order, with each phase's per-Unit
  // stages as one block.
  stages.splice(0, stages.length, ...stageRouteOrder(stages));

  // A team plugin's scope runs the base stages its include_stages names, so
  // each included stage's row carries that scope, as if the stage named it.
  // An include no installed stage has is left out (plugin sync holds the team
  // plugin and says so), never an error. Such a scope counts as stage-declared
  // even when nothing resolves, so composedFoldBack never keeps its old column
  // as a composer-authored scope's.
  const bySlug = new Map(stages.map((stage) => [stage.slug, stage]));
  const includingScopes: string[] = [];
  for (const meta of Object.values(loadScopeMetadataAll())) {
    if (meta.includeStages === undefined) continue;
    includingScopes.push(meta.name);
    for (const slug of meta.includeStages) {
      const stage = bySlug.get(slug);
      if (stage && !(stage.scopes ?? []).includes(meta.name)) stage.scopes = [...(stage.scopes ?? []), meta.name];
    }
  }
  const stockScopeNames = new Set([...stageDeclaredScopeNames(stages), ...includingScopes]);

  // Resolve per-stage rule chain. Strict-additive: every applicable rule
  // appears in rules_in_context (org+team+project + phase when stage's
  // `phase:` matches the rule's filename suffix). The walk + parse +
  // validate happens once per compile; downstream consumers (dispatcher,
  // doctor) read pre-resolved arrays off graph nodes — no runtime walks
  // of .claude/rules/.
  const rules = loadRules(options.teamFolders);
  for (const stage of stages) {
    stage.rules_in_context = resolveRulesForStage(stage, rules);
  }

  // Resolve per-stage sensor imports. Pull authoring: each stage's
  // sensors[] list is looked up against the manifest registry; dispatch
  // policy, severity, category, and matches are copied into the resolved
  // entry. Unknown ids throw —
  // authoring errors fail loud at compile, not at fire time.
  const sensorsById = loadSensors();
  for (const stage of stages) {
    stage.sensors_applicable = resolveSensorsForStage(stage, sensorsById);
  }

  applyPluginSelection(stages);
  validateSelectionClosure(stages);

  // Edge-local invariant: for every edge A in B.requires_stage,
  // numericOrder(A) < numericOrder(B). Topological sort is non-unique
  // in the presence of fan-out (Construction's NFR and functional-
  // design branches are independent); sort-equivalence would be
  // tautological. The edge-local check captures the real failure mode.
  const numberLookup = new Map(stages.map((s) => [s.slug, s.number]));
  for (const stage of stages) {
    for (const dep of stage.requires_stage ?? []) {
      const depNum = numberLookup.get(dep);
      if (!depNum) {
        throw new Error(
          `Unknown requires_stage: "${dep}" on stage "${stage.slug}". ` +
            `Every requires_stage entry must reference a known stage slug.`
        );
      }
      if (numericStageOrder(depNum, stage.number) >= 0) {
        throw new Error(
          `Compile invariant violated: stage "${stage.slug}" (${stage.number}) ` +
            `requires "${dep}" (${depNum}) - dependency must be lower-numbered. ` +
            `Fix: either renumber in stage-graph.json to match the dependency ` +
            `direction, or remove the offending requires_stage edge.`
        );
      }
    }
  }

  // Run-order invariant: the runtime walks a phase's per-Unit stages as one
  // block, so a per-Unit stage must not require a stage that runs once per
  // intent after that block starts; each Unit would reach it before the stage
  // it needs had run.
  const runPosition = new Map(stages.map((s, i) => [s.slug, i]));
  for (const stage of stages) {
    for (const dep of stage.requires_stage ?? []) {
      if ((runPosition.get(dep) ?? -1) < (runPosition.get(stage.slug) ?? -1)) continue;
      throw new Error(
        `Stage "${stage.slug}" runs once per Unit of Work, but it requires "${dep}", ` +
          `which runs once for the whole intent after the Units. ` +
          `Fix: remove "${dep}" from its requires_stage, or drop its for_each: unit-of-work.`
      );
    }
  }

  // Swarm-trigger guard (advisory): the autonomous Construction swarm fires
  // on a field match — for_each: unit-of-work + mode: subagent (see
  // SWARM_FOR_EACH / SWARM_MODE in aidlc-orchestrate.ts). A per-unit
  // Construction stage carrying any OTHER mode silently falls off the swarm
  // path and builds its units serially, which is legal (the topology is the
  // author's call) but easy to do by accident when retuning modes. Warn on
  // stderr; never fail — warnings do not affect the emitted JSON, so
  // compile --check parity is untouched.
  for (const stage of stages) {
    if (
      stage.phase === "construction" &&
      stage.for_each === "unit-of-work" &&
      stage.workspace_requires === true &&
      stage.mode !== "subagent"
    ) {
      console.error(
        `[advisory] stage "${stage.slug}" is the per-unit build stage ` +
          `(for_each: unit-of-work + workspace_requires) but mode is ` +
          `"${stage.mode}", not "subagent" - the autonomous Construction ` +
          `swarm will NOT fire for it; units build serially.`
      );
    }
  }

  // The grid transpose covers only frontmatter-declared (stock) scopes;
  // composed scopes have no frontmatter producer, so a bare re-transpose would
  // drop them. Fold them back from the durable aidlc/scopes/ records, falling
  // back to the on-disk grid for an install composed before records existed —
  // a recompile must never destroy an approved composed scope.
  let onDiskGrid: string | null = null;
  try {
    onDiskGrid = readFileSync(scopeGridPath(), "utf-8");
  } catch {
    /* first compile: no grid on disk yet */
  }
  const selectedScopeNames = enabledScopeNames();
  const installedScopeNames = new Set(Object.keys(loadScopeMetadataAll()));
  const foldBack = composedFoldBack(
    loadComposedScopeRecords(),
    onDiskGrid,
    stockScopeNames,
    installedScopeNames,
  );
  const composedNames = foldBack.names;
  const seededScopeNames =
    selectedScopeNames === null
      ? undefined
      : new Set([...selectedScopeNames].filter((name) => !composedNames.has(name)));
  return {
    json: canonicalStageGraphJson(stages),
    gridJson: canonicalScopeGridJson(
      filterScopeGrid(
        mergeComposedScopes(
          transposeScopeGrid(
            stages.filter((s) => s.enabled !== false),
            seededScopeNames,
          ),
          foldBack.json,
          composedNames,
        ),
        selectedScopeNames,
        composedNames,
      ),
    ),
    stages,
    composedScopes: {
      names: composedNames,
      recordNames: foldBack.recordNames,
      gridOnlyNames: foldBack.gridOnlyNames,
    },
  };
}

function buildGraphStage(
  parsed: StageFrontmatter,
  phase: string,
  number: string,
  name: string
): GraphStage {
  const slug = parsed.slug;
  // Support_agents + produces + requires_stage are always arrays
  // (parseStageFrontmatter normalises empty).
  const support_agents = parsed.support_agents ?? [];
  const produces = parsed.produces ?? [];
  // Dependency edges are set-valued. Normalize copy-paste duplicates here so
  // every graph consumer, including topoSort's indegree accounting, observes
  // the same edge cardinality as the compile-time number seeder.
  const requires_stage = [...new Set(parsed.requires_stage ?? [])];
  const consumesRaw = parsed.consumes ?? [];
  const consumes: Consume[] = consumesRaw.map((c) => {
    const out: Consume = {
      artifact: c.artifact,
      required: c.required,
    };
    if (c.conditional_on !== undefined) {
      out.conditional_on = c.conditional_on;
    }
    return out;
  });

  const stage: GraphStage = {
    slug,
    number,
    name,
    phase: parsed.phase ?? phase,
    execution: parsed.execution,
    lead_agent: parsed.lead_agent,
    support_agents,
    mode: parsed.mode,
    produces,
    consumes,
    requires_stage,
    inputs: parsed.inputs ?? "",
    outputs: parsed.outputs ?? "",
    // Filled by resolveRulesForStage in compileStageGraph after the
    // sort. The field is REQUIRED on GraphStage; assigning [] here
    // keeps the type honest until resolution runs.
    rules_in_context: [],
    // Filled by resolveSensorsForStage in compileStageGraph. Same
    // discipline as rules_in_context — REQUIRED on GraphStage.
    sensors_applicable: [],
  };
  if (parsed.plugin !== undefined) {
    stage.plugin = parsed.plugin;
  }
  if (parsed.condition !== undefined) {
    stage.condition = parsed.condition;
  }
  if (parsed.for_each !== undefined) {
    stage.for_each = parsed.for_each;
  }
  if (parsed.workspace_requires !== undefined) {
    stage.workspace_requires = parsed.workspace_requires;
  }
  if (parsed.ars !== undefined) {
    stage.ars = parsed.ars;
  }
  if (parsed.optional_produces !== undefined) {
    stage.optional_produces = parsed.optional_produces;
  }
  const cites = consumesRaw.filter((c) => c.cited === true).map((c) => c.artifact);
  if (cites.length > 0) {
    stage.cites = cites;
  }
  if (parsed.produces_kinds !== undefined) {
    stage.produces_kinds = parsed.produces_kinds;
  }
  if (parsed.when !== undefined) {
    stage.when = parsed.when;
  }
  if (parsed.sensors !== undefined) {
    stage.sensors = parsed.sensors;
  }
  if (parsed.scopes !== undefined) {
    stage.scopes = parsed.scopes;
  }
  if (parsed.reviewer !== undefined) {
    stage.reviewer = parsed.reviewer;
    stage.review_artifact = parsed.review_artifact;
    // Default the cap to 2 when a reviewer is declared but no explicit cap is
    // set. The parser (V1) now returns a real number and validateStageFrontmatter
    // (V2) rejects a non-positive-integer cap upstream, so this should always
    // see a valid number or undefined. Keep the coercion defensive: a value
    // that isn't a positive integer falls back to the default 2 rather than
    // letting NaN reach stage-graph.json.
    const cap = Number(parsed.reviewer_max_iterations);
    stage.reviewer_max_iterations =
      parsed.reviewer_max_iterations !== undefined &&
      Number.isInteger(cap) &&
      cap >= 1
        ? cap
        : 2;
    // Default the class to "adversarial" (the pre-class behavior) when a
    // reviewer is declared without one. Schema (V2) rejects any value other
    // than adversarial/advisory upstream; keep the coercion defensive so a
    // bad value degrades to the strict default rather than leaking through.
    stage.review_class =
      parsed.review_class === "advisory" ? "advisory" : "adversarial";
  }
  if (parsed.summary_confirmation !== undefined) {
    stage.summary_confirmation = parsed.summary_confirmation;
  }
  if (parsed.runner !== undefined) {
    stage.runner = parsed.runner;
  }
  return stage;
}

function runCompileCheck(): void {
  const { json, gridJson } = compileStageGraph({ teamFolders: teamRuleFolders(resolveProjectDir()) });
  const graphOnDisk = readFileSync(stageGraphPath(), "utf-8");
  if (json !== graphOnDisk) {
    console.error(
      `stage-graph.json is out of date. Run \`${aidlcToolInvocation("graph", undefined, false)} compile\` to regenerate.`
    );
    process.exit(1);
  }
  // The scope grid is the second compiled artifact (the transpose of every
  // stage's scopes:). Same drift discipline as stage-graph.json — a stale
  // grid (someone edited a stage's scopes: without recompiling) fails CI.
  // Read the grid path lazily so a missing grid file reports the same way
  // as a stale one rather than throwing an unhandled ENOENT. The on-disk
  // bytes are re-emitted through the canonical emitter before comparing:
  // the composer APPENDS its approved entry (insertion order, end of file)
  // while the emitter sorts scope keys, so a purely positional difference
  // must not read as drift — only a real content difference (a cell, a
  // scope, a stage set) fails the check.
  let gridOnDisk: string;
  try {
    gridOnDisk = readFileSync(scopeGridPath(), "utf-8");
  } catch {
    gridOnDisk = "";
  }
  try {
    const parsed = JSON.parse(gridOnDisk) as ScopeGrid;
    const sorted: ScopeGrid = {};
    for (const k of Object.keys(parsed).sort()) sorted[k] = parsed[k];
    gridOnDisk = canonicalScopeGridJson(sorted);
  } catch {
    /* unparseable/missing grid: compare the raw bytes (guaranteed drift) */
  }
  if (gridJson !== gridOnDisk) {
    console.error(
      `scope-grid.json is out of date. Run \`${aidlcToolInvocation("graph", undefined, false)} compile\` to regenerate.`
    );
    process.exit(1);
  }
}

// --- CLI ---

type Handler = (args: string[]) => Promise<void> | void;

function requireArg(args: string[], label: string): string {
  if (args.length === 0 || args[0].startsWith("--")) {
    throw new Error(`Missing required argument: <${label}>`);
  }
  return args[0];
}

// A required VALUED flag (--flag <value>). Throws when the flag is absent or
// its value slot is missing/another flag.
function requireFlag(args: string[], flag: string): string {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length || args[idx + 1].startsWith("--")) {
    throw new Error(`Missing required flag: ${flag} <value>`);
  }
  return args[idx + 1];
}

function printSlugs(stages: GraphStage[]): void {
  for (const s of stages) console.log(s.slug);
}

// --- ARS (Autonomy Risk Score) deterministic scoring ---
//
// The composer persona scores the five entropy components from evidence (the
// knowledge half); THIS code owns every downstream number: the weighted
// composite, band labels, the per-stage expected-value screen against the
// cost-prior table, nearest stock scopes by grid diff count, and the two
// pre-rendered gate tables. Same component scores in, same proposal numbers
// out — auditable and runnable without an LLM. All constants live in
// tools/data/ars-priors.json (schema-versioned); the persona's tables are
// documentation of that file, not the source. The composite stays an
// ADVISORY index: nothing deterministic routes on it.

// The component symbols and project types are shared with the stage schema
// (a stage's own `ars:` block is validated against the same lists).
const ARS_COMPONENTS = ARS_COMPONENT_KEYS;
export type ArsComponent = ArsComponentKey;
type ArsBand = "LOW" | "MED" | "HIGH";
type ArsDecision = "EXECUTE" | "SKIP" | "COMPLETED";
const ARS_PROJECT_TYPES = ARS_PROJECT_TYPE_KEYS;
type ArsProjectType = ArsProjectTypeKey;
// The shipped priors' roles: a stage block's, plus `project-type`, which only
// reverse-engineering carries (its own store check decides whether to scan,
// so a judged CSU never drops it, #2575). A plugin stage's project_types keeps
// its component arithmetic on its own kind.
const ARS_PRIOR_ROLES: readonly string[] = [...ARS_ROLES, "project-type"];

/** IEEE summation of the weighted terms can land a hair under an exact
 *  half-point - 0.75 + 12.45 + 7.3 evaluates to 20.499999999999996, which
 *  Math.round would drop into the band BELOW the one the documented formula
 *  computes exactly, and the band label is the one thing the gate table
 *  bolds. Normalising the sum at a precision far above the accumulated
 *  error (~1e-14 at composite magnitudes) makes the rounded total agree
 *  with exact arithmetic and keeps `raw` free of 62.74999999999999 noise. */
const ARS_RAW_PRECISION = 9;

interface ArsPriors {
  schemaVersion: number;
  weights: Record<ArsComponent, number>;
  componentInfo: Record<ArsComponent, { name: string }>;
  componentBands: { lowMax: number; medMax: number };
  compositeBands: Array<{ min: number; max: number; label: string; shape: string }>;
  evThresholds: Record<string, number>;
  stages: Record<
    string,
    {
      targets: ArsComponent[];
      cost: number | null;
      role?: string;
      // Present only on stages whose compiled `condition:` restricts them to
      // one kind of project (today: reverse-engineering, brownfield-only).
      // Absent = the stage runs on either project type. With role
      // `project-type` the stage also RUNS on these types, whatever it scores.
      projectTypes?: ArsProjectType[];
    }
  >;
}

export interface ArsScreenRow {
  stage: string;
  number: string;
  decision: ArsDecision;
  screen:
    | "component"
    | "initialization"
    | "core"
    | "phase-gate"
    | "structural"
    | "project-type"
    | "no-cost-prior"
    | "no-prior"
    | "completed";
  // Where the row's prior came from: the shipped priors file, the stage's own
  // `ars:` frontmatter block (plugin stages), or nowhere (`no-prior`).
  priorSource: "shipped" | "stage" | null;
  targets: ArsComponent[];
  cost: number | null;
  maxTargetScore: number | null;
  threshold: number | null;
  reason: string;
}

export interface ArsResult {
  schemaVersion: 1;
  components: Record<ArsComponent, { name: string; score: number; band: ArsBand }>;
  composite: { raw: number; total: number; label: string; shape: string };
  evScreen: ArsScreenRow[];
  screenGrid: Record<string, "EXECUTE" | "SKIP">;
  nearestScopes: Array<{ scope: string; diff: number; differs: string[] }>;
  completed: string[];
  projectType: ArsProjectType | null;
  tables: { arsScores: string; stageDecisions: string };
}

/** Resolve tools/data/ars-priors.json. AIDLC_ARS_PRIORS mirrors the
 *  AIDLC_SCOPE_GRID test seam. Evaluated at call time. */
function arsPriorsPath(): string {
  return process.env.AIDLC_ARS_PRIORS ?? join(resolveDataDir(), "ars-priors.json");
}

/** Load + schema-validate the priors file. Throws (-> exit 1 via main's
 *  catch) on any violation: a silent fallback default would reintroduce
 *  exactly the unauditable arithmetic this file exists to remove. */
export function loadArsPriors(): ArsPriors {
  const p = arsPriorsPath();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(p, "utf-8"));
  } catch (err) {
    throw new Error(`cannot read ars priors at ${p}: ${errorMessage(err)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`ars priors at ${p}: not a JSON object.`);
  }
  const priors = parsed as ArsPriors;
  if (priors.schemaVersion !== 1) {
    throw new Error(
      `ars priors at ${p}: unsupported schemaVersion ${String(priors.schemaVersion)} (expected 1).`
    );
  }
  let weightSum = 0;
  for (const c of ARS_COMPONENTS) {
    const w = priors.weights?.[c];
    if (typeof w !== "number" || w < 0 || w > 1) {
      throw new Error(`ars priors: weights.${c} must be a number in [0,1].`);
    }
    weightSum += w;
    if (typeof priors.componentInfo?.[c]?.name !== "string") {
      throw new Error(`ars priors: componentInfo.${c}.name is missing.`);
    }
  }
  if (Math.abs(weightSum - 1) > 1e-9) {
    throw new Error(`ars priors: weights must sum to 1.0 (got ${weightSum}).`);
  }
  const lowMax = priors.componentBands?.lowMax;
  const medMax = priors.componentBands?.medMax;
  if (
    typeof lowMax !== "number" ||
    typeof medMax !== "number" ||
    !(0 < lowMax && lowMax < medMax && medMax <= 1)
  ) {
    throw new Error("ars priors: componentBands must satisfy 0 < lowMax < medMax <= 1.");
  }
  if (!Array.isArray(priors.compositeBands) || priors.compositeBands.length === 0) {
    throw new Error("ars priors: compositeBands must be a non-empty array.");
  }
  let expectMin = 0;
  for (const b of priors.compositeBands) {
    if (
      b.min !== expectMin ||
      typeof b.max !== "number" ||
      b.max < b.min ||
      typeof b.label !== "string" ||
      typeof b.shape !== "string"
    ) {
      throw new Error("ars priors: compositeBands must tile 0..100 contiguously with label + shape.");
    }
    expectMin = b.max + 1;
  }
  if (expectMin !== 101) {
    throw new Error("ars priors: compositeBands must end at 100.");
  }
  for (const [key, t] of Object.entries(priors.evThresholds ?? {})) {
    if (typeof t !== "number" || t < 0 || t > 1) {
      throw new Error(`ars priors: evThresholds["${key}"] must be a number in [0,1].`);
    }
  }
  // Each entry follows the same rules as a stage's own ars: block
  // (aidlc-stage-schema.ts), so the two sources cannot drift; the one word
  // only this file may use is the `project-type` role (ARS_PRIOR_ROLES).
  const hasRepeats = (list: readonly unknown[]): boolean => new Set(list).size !== list.length;
  for (const [slug, st] of Object.entries(priors.stages ?? {})) {
    if (
      !Array.isArray(st.targets) ||
      st.targets.some((t) => !ARS_COMPONENTS.includes(t)) ||
      hasRepeats(st.targets)
    ) {
      throw new Error(
        `ars priors: stages.${slug}.targets must be a subset of {${ARS_COMPONENTS.join(", ")}}, without repeats.`
      );
    }
    if (st.role !== undefined && !ARS_PRIOR_ROLES.includes(st.role)) {
      throw new Error(
        `ars priors: stages.${slug}.role must be one of {${ARS_PRIOR_ROLES.join(", ")}}.`
      );
    }
    if (st.role === "project-type" && st.projectTypes === undefined) {
      throw new Error(
        `ars priors: stages.${slug}.role project-type needs projectTypes (the project types the stage runs on).`
      );
    }
    // Type before lookup: `String(cost) in evThresholds` alone accepts the
    // STRING "1", which then leaks into the result JSON's cost fields and
    // breaks the `number | null` contract this interface declares.
    if (st.cost !== null && typeof st.cost !== "number") {
      throw new Error(
        `ars priors: stages.${slug}.cost must be a number or null (got ${typeof st.cost}).`
      );
    }
    if (st.cost !== null && !(Number.isInteger(st.cost) && st.cost >= ARS_COST_MIN && st.cost <= ARS_COST_MAX)) {
      throw new Error(
        `ars priors: stages.${slug}.cost must be null or an integer ${ARS_COST_MIN}..${ARS_COST_MAX} (got ${st.cost}).`
      );
    }
    if (st.cost !== null && !(String(st.cost) in (priors.evThresholds ?? {}))) {
      throw new Error(`ars priors: stages.${slug}.cost ${String(st.cost)} has no evThresholds entry.`);
    }
    if (st.projectTypes !== undefined) {
      if (
        !Array.isArray(st.projectTypes) ||
        st.projectTypes.length === 0 ||
        st.projectTypes.some((t) => !ARS_PROJECT_TYPES.includes(t)) ||
        hasRepeats(st.projectTypes)
      ) {
        throw new Error(
          `ars priors: stages.${slug}.projectTypes must be a non-empty subset of {${ARS_PROJECT_TYPES.join(", ")}}, without repeats.`
        );
      }
    }
  }
  return priors;
}

/** The deterministic half of the composer's Step 2/4/6/8a: composite +
 *  bands + EV screen + nearest stock scopes + gate tables. Pure with
 *  respect to its inputs; throws on out-of-range scores or unknown stage
 *  slugs (same typo discipline as validate-grid). */
export function computeArs(
  scores: Record<ArsComponent, number>,
  opts?: { completed?: string[]; projectType?: ArsProjectType }
): ArsResult {
  const priors = loadArsPriors();
  for (const c of ARS_COMPONENTS) {
    const v = scores[c];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`--${c} must be a number in [0.00, 1.00] (got ${String(v)}).`);
    }
    // The rubric and every rendered table speak in two decimals. Banding reads
    // the EXACT value while `fmt` renders it rounded, so a finer input makes
    // the two disagree in print: 0.299 renders "0.30 | LOW" against the
    // documented LOW < 0.30, and 0.4004 yields "reduces CSU=0.40 > threshold
    // 0.4". Rejecting here keeps table and band incapable of contradicting.
    if (Number(v.toFixed(2)) !== v) {
      throw new Error(`--${c} must have at most two decimals (got ${String(v)}).`);
    }
  }
  const graph = loadGraph();
  const knownSlugs = new Set(graph.map((s) => s.slug));
  const completed = opts?.completed ?? [];
  for (const slug of completed) {
    if (!knownSlugs.has(slug)) {
      throw new Error(`--completed names unknown stage "${slug}" - not in the compiled stage graph.`);
    }
  }
  // Same discipline for the priors themselves: an entry naming a stage the
  // compiled graph does not know is stale data, not a screening input. The
  // check runs against the UNFILTERED graph on purpose - loadGraph() drops
  // stages a plugin selection marked `enabled: false`, and the shipped
  // priors name every core stage, so screening against the filtered set
  // would make every `ars` call exit 1 on an install that disabled one.
  // A slug missing from the unfiltered graph is still stale and still throws.
  const compiledSlugs = new Set(loadStageGraphAll().map((s) => s.slug));
  for (const slug of Object.keys(priors.stages)) {
    if (!compiledSlugs.has(slug)) {
      throw new Error(`ars priors: stages.${slug} is not in the compiled stage graph.`);
    }
  }

  const band = (v: number): ArsBand =>
    v < priors.componentBands.lowMax ? "LOW" : v < priors.componentBands.medMax ? "MED" : "HIGH";
  const fmt = (v: number): string => v.toFixed(2);
  const sym = (c: ArsComponent): string => c.toUpperCase();

  const components = {} as ArsResult["components"];
  for (const c of ARS_COMPONENTS) {
    components[c] = { name: priors.componentInfo[c].name, score: scores[c], band: band(scores[c]) };
  }
  const raw = Number(
    (100 * ARS_COMPONENTS.reduce((acc, c) => acc + priors.weights[c] * scores[c], 0)).toFixed(
      ARS_RAW_PRECISION
    )
  );
  const total = Math.round(raw);
  const compositeBand = priors.compositeBands.find((b) => total >= b.min && total <= b.max);
  if (!compositeBand) {
    throw new Error(`composite ${total} falls outside the compositeBands coverage.`);
  }

  // Pass 1 - decide every stage except phase-gates (they key off the other
  // decisions in their phase). COMPLETED (in-flight context) wins over any
  // screen: the stage already ran, so it stays EXECUTE in the derived grid.
  const completedSet = new Set(completed);
  const projectType = opts?.projectType;
  // A stage whose compiled `condition:` restricts it to one project type is
  // decided by that condition, not by the component arithmetic: without this
  // the screen could emit `reverse-engineering EXECUTE` on a greenfield
  // project, contradicting the stage the composer would have to run. Only a
  // COMPLETED stage outranks it (it already ran; in-flight evidence wins).
  const offProjectType = (p?: { projectTypes?: ArsProjectType[] }): boolean =>
    projectType !== undefined &&
    p?.projectTypes !== undefined &&
    !p.projectTypes.includes(projectType);
  // A stage the shipped priors do not name may carry its own prior in its
  // frontmatter (`ars:` - plugin stages; docs/reference/15-stage-definition.md).
  // The shipped entry wins when both exist, so core screening never changes
  // under a stage-side edit. The node's cost is checked against the loaded
  // evThresholds here because the stage schema validates the block's shape,
  // not its coupling to this file - and a cost with no threshold would
  // otherwise decide EXECUTE/SKIP against `undefined`, silently.
  type StagePrior = ArsPriors["stages"][string];
  const priorOf = new Map<string, { prior: StagePrior; source: "shipped" | "stage" }>();
  for (const s of graph) {
    const shipped = priors.stages[s.slug];
    if (shipped !== undefined) {
      priorOf.set(s.slug, { prior: shipped, source: "shipped" });
      continue;
    }
    if (s.ars === undefined) continue;
    if (s.ars.cost !== null && !(String(s.ars.cost) in (priors.evThresholds ?? {}))) {
      throw new Error(
        `stage ${s.slug}: ars.cost ${String(s.ars.cost)} has no evThresholds entry in ars-priors.json.`
      );
    }
    const prior: StagePrior = { targets: s.ars.targets, cost: s.ars.cost };
    if (s.ars.role !== undefined) prior.role = s.ars.role;
    if (s.ars.project_types !== undefined) prior.projectTypes = s.ars.project_types;
    priorOf.set(s.slug, { prior, source: "stage" });
  }

  const decisionOf = new Map<string, ArsDecision>();
  const deferred = new Set<string>();
  for (const s of graph) {
    const p = priorOf.get(s.slug)?.prior;
    if (completedSet.has(s.slug)) {
      decisionOf.set(s.slug, "COMPLETED");
    } else if (offProjectType(p)) {
      decisionOf.set(s.slug, "SKIP");
    } else if (p?.role === "phase-gate") {
      deferred.add(s.slug);
    } else if (p?.role === "initialization" || p?.role === "core" || p?.role === "project-type") {
      decisionOf.set(s.slug, "EXECUTE");
    } else if (!p || p.role === "structural" || p.cost === null) {
      decisionOf.set(s.slug, "SKIP");
    } else {
      const maxTarget = p.targets.length > 0 ? Math.max(...p.targets.map((t) => scores[t])) : 0;
      const threshold = priors.evThresholds[String(p.cost)];
      decisionOf.set(s.slug, maxTarget > threshold ? "EXECUTE" : "SKIP");
    }
  }
  // Pass 2 - a phase-gate executes iff other work in its phase executes or
  // already ran (persona: approval-handoff is "Always at ideation->inception
  // boundary"; when the whole phase folds away, the boundary does not exist).
  // Activity is read from non-gate stages only: a gate, pending or already
  // completed, marks a boundary and is not work, so gates in an otherwise
  // skipped phase cannot keep each other alive.
  const activePhases = new Set(
    graph
      .filter((o) => {
        const decision = decisionOf.get(o.slug);
        return priorOf.get(o.slug)?.prior.role !== "phase-gate" &&
          (decision === "EXECUTE" || decision === "COMPLETED");
      })
      .map((o) => o.phase)
  );
  for (const s of graph) {
    if (deferred.has(s.slug)) decisionOf.set(s.slug, activePhases.has(s.phase) ? "EXECUTE" : "SKIP");
  }

  // Pass 3 - render the screen rows in graph order with the reasoning the
  // gate table shows verbatim.
  const evScreen: ArsScreenRow[] = [];
  for (const s of graph) {
    const resolved = priorOf.get(s.slug);
    const p = resolved?.prior;
    const decision = decisionOf.get(s.slug) as ArsDecision;
    const base = {
      stage: s.slug,
      number: s.number,
      decision,
      priorSource: resolved?.source ?? null,
      targets: p?.targets ?? [],
      cost: p?.cost ?? null,
      maxTargetScore: null as number | null,
      threshold: null as number | null,
    };
    if (decision === "COMPLETED") {
      evScreen.push({
        ...base,
        screen: "completed",
        reason: "completed - in-flight evidence; kept as EXECUTE in the derived grid",
      });
    } else if (!p) {
      evScreen.push({
        ...base,
        screen: "no-prior",
        reason: "no entry in ars-priors.json and no ars: block on the stage - not screenable",
      });
    } else if (offProjectType(p)) {
      evScreen.push({
        ...base,
        screen: "project-type",
        reason: `project is ${String(projectType)} - the stage's compiled condition restricts it to ${(p.projectTypes ?? []).join("/")} projects`,
      });
    } else if (p.role === "project-type") {
      // Today only reverse-engineering, whose own store check runs first.
      const reuse = "when an earlier scan's code map is still current it asks whether to reuse it";
      evScreen.push({
        ...base,
        screen: "project-type",
        reason: projectType === undefined
          ? `no project type given - existing code always gets this stage and a new project leaves it out; ${reuse}`
          : `project is ${projectType} - existing code always gets this stage; ${reuse}`,
      });
    } else if (p.role === "initialization") {
      evScreen.push({ ...base, screen: "initialization", reason: "initialization - always runs" });
    } else if (p.role === "core") {
      evScreen.push({ ...base, screen: "core", reason: "spine - always (core implementation / verification)" });
    } else if (p.role === "phase-gate") {
      evScreen.push({
        ...base,
        screen: "phase-gate",
        reason:
          decision === "EXECUTE"
            ? `phase gate - other ${s.phase} stages execute, so the boundary exists`
            : `phase gate - every other ${s.phase} stage folds away, so the boundary does not exist`,
      });
    } else if (p.role === "structural") {
      evScreen.push({
        ...base,
        screen: "structural",
        reason: "structural (decomposition) - not numerically screenable; mechanical default SKIP, human judgment at the gate",
      });
    } else if (p.cost === null) {
      const noCost = resolved?.source === "stage"
        ? "the stage's ars: block declares no cost"
        : "no cost prior in the shipped table";
      evScreen.push({
        ...base,
        screen: "no-cost-prior",
        reason: `${noCost} - not numerically screenable; human judgment at the gate`,
      });
    } else if (p.targets.length === 0) {
      // A costed prior that names no component is legal (the priors schema and
      // the stage schema both allow an empty list) but can never clear its
      // threshold: pass 1 scored it 0 and decided SKIP. Say so instead of
      // reducing over an empty array, which would throw and take every `ars`
      // call on the install down with it.
      const threshold = priors.evThresholds[String(p.cost)];
      evScreen.push({
        ...base,
        threshold,
        screen: "component",
        reason: `no target component - nothing can clear threshold ${threshold} (cost ${p.cost}); mechanical default SKIP, human judgment at the gate`,
      });
    } else {
      const maxSym = p.targets.reduce((a, b) => (scores[a] >= scores[b] ? a : b));
      const maxTarget = scores[maxSym];
      const threshold = priors.evThresholds[String(p.cost)];
      evScreen.push({
        ...base,
        maxTargetScore: maxTarget,
        threshold,
        screen: "component",
        reason:
          decision === "EXECUTE"
            ? `reduces ${sym(maxSym)}=${fmt(maxTarget)} > threshold ${threshold} (cost ${p.cost})`
            : `max target ${sym(maxSym)}=${fmt(maxTarget)} <= threshold ${threshold} (cost ${p.cost})`,
      });
    }
  }

  const screenGrid: Record<string, "EXECUTE" | "SKIP"> = {};
  for (const s of graph) {
    screenGrid[s.slug] = decisionOf.get(s.slug) === "SKIP" ? "SKIP" : "EXECUTE";
  }

  // Nearest stock scopes by grid diff count against the mechanical screen
  // grid. The composer's folded grid may differ - this is the deterministic
  // starting signal, not the proposal.
  const nearestScopes = nearestStockScopes(screenGrid);

  const arsScores = [
    "| Component | Symbol | Score | Band |",
    "|-----------|--------|-------|------|",
    ...ARS_COMPONENTS.map(
      (c) => `| ${components[c].name} | ${sym(c)} | ${fmt(scores[c])} | ${components[c].band} |`
    ),
    `| **Composite ARS (advisory)** | - | **${total} / 100** | **${compositeBand.label}** |`,
  ].join("\n");
  const stageDecisions = [
    "| # | Stage | Decision | Reasoning |",
    "|---|-------|----------|-----------|",
    ...evScreen.map((r) => `| ${r.number} | ${r.stage} | ${r.decision} | ${r.reason} |`),
  ].join("\n");

  return {
    schemaVersion: 1,
    components,
    composite: { raw, total, label: compositeBand.label, shape: compositeBand.shape },
    evScreen,
    screenGrid,
    nearestScopes,
    completed,
    projectType: opts?.projectType ?? null,
    tables: { arsScores, stageDecisions },
  };
}

// The composer's scores for the plan a front compose dispatch is working out
// (#2575). The dispatch opens the record with its request id and the project
// type the scan found then; `ars` fills it with the scores it screened, and
// `validate-grid` keeps the plan its last routed run passed, the one the gate
// shows, with the project type that run was given. Creation of that plan takes
// its stage changes, and its type when the composer planned for another type
// than that scan's (the plan's type, never a scan the folder has outgrown),
// writes the scores on WORKFLOW_STARTED, then removes the record. The plan
// also keeps the depth, settings and Guard Policy the gate showed beside its
// stages, so the creation that approves it runs at them. The plan the gate
// showed is the one kept before the person's reply to it: each plan keeps the
// time it was kept, and a different plan validated later moves it to `earlier`,
// so a composer run again after the reply (one gone by the Approve turn, a new
// chat) never stands in for the plan they saw (keptComposerPlans). It sits
// beside the proposal, in the space's gitignored engine dir. Every step is
// best-effort: a record that cannot be read or written records nothing.
export type ArsMethod = "codekb" | "fallback";
type ProjectTypeWord = "brownfield" | "greenfield";
interface ComposerScores {
  request: string;
  scanned?: ProjectTypeWord;
  scores?: Record<ArsComponent, number>;
  method?: ArsMethod;
  plan?: KeptComposerPlan;
  // The plans kept before `plan`, oldest first.
  earlier?: KeptComposerPlan[];
  // Creation named the approval of the plan the person saw (markComposerPlanNamed).
  named?: true;
}
const isProjectTypeWord = (value: unknown): value is ProjectTypeWord => value === "brownfield" || value === "greenfield";
export interface KeptComposerPlan {
  scope: string;
  changes: PlanChanges;
  projectType?: ProjectTypeWord;
  // Each only where it differs from the scope the plan runs on: creation_depth,
  // creation_settings, and a Guard Policy above that scope's default.
  depth?: CreationDepth;
  settings?: SettingsChanges;
  guardPolicy?: GuardPolicy;
  // When a routed run kept it. A plan an older version kept has none.
  at?: string;
}
const KEPT_EARLIER_MAX = 8;
type CreationDepth = NonNullable<ScopeValidation["creation_depth"]>;
const CREATION_DEPTHS: readonly CreationDepth[] = ["minimal", "standard", "comprehensive"];

/** The depth a composed plan's work is created at unless the person named one:
 *  its own, which the record keeps only where it differs from the scope the
 *  plan runs on and creation passes as --depth, else that scope's, which intent
 *  create records when no depth is passed (handleIntentCreateStateBuild in
 *  aidlc-utility.ts, not shared code: t351 holds the two to the same word). None
 *  for a scope whose depth is not one of the three words. */
export function composedPlanDepth(plan: Pick<KeptComposerPlan, "scope" | "depth">): CreationDepth | undefined {
  const word = plan.depth ?? (loadScopeMapping()[plan.scope]?.depth ?? "").toLowerCase();
  return CREATION_DEPTHS.find((depth) => depth === word);
}

/** A kept settings record whose every key is a setting and every value one of
 *  its words, or null: a record edited by hand never reaches a command. */
function keptSettings(value: unknown): SettingsChanges | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const settings: SettingsChanges = {};
  for (const [key, word] of Object.entries(value)) {
    if (key === "review" && (REVIEW_CLASSES as readonly unknown[]).includes(word)) settings.review = word as ReviewClass;
    else if ((CEREMONY_KEYS as readonly string[]).includes(key) && (word === "on" || word === "off")) settings[key as CeremonyKey] = word;
    else return null;
  }
  return settings;
}

const KEPT_SLUG = /^[a-z0-9][a-z0-9-]*$/;

export function composerScoresPath(projectDir: string): string {
  return join(dirname(composerProposalPath(projectDir)), "composer-scores.json");
}

function composerScoresRel(projectDir: string): string {
  return relative(projectDir, composerScoresPath(projectDir));
}

function readComposerScores(projectDir: string): ComposerScores | null {
  try {
    const parsed = JSON.parse(
      readFileSync(recordFileTargetOrThrow(projectDir, composerScoresRel(projectDir)), "utf-8"),
    ) as Partial<ComposerScores> | null;
    if (typeof parsed?.request !== "string" || parsed.request === "") return null;
    const record: ComposerScores = { request: parsed.request };
    if (isProjectTypeWord(parsed.scanned)) record.scanned = parsed.scanned;
    const scores = parsed.scores;
    if (scores !== undefined) {
      if (!ARS_COMPONENTS.every((c) => typeof scores?.[c] === "number" && scores[c] >= 0 && scores[c] <= 1)) return null;
      record.scores = Object.fromEntries(ARS_COMPONENTS.map((c) => [c, scores[c]])) as Record<ArsComponent, number>;
    }
    if (parsed.method === "codekb" || parsed.method === "fallback") record.method = parsed.method;
    const plan = keptPlanOf(parsed.plan);
    if (plan !== null) record.plan = plan;
    const earlier = Array.isArray(parsed.earlier) ? parsed.earlier.flatMap((entry) => keptPlanOf(entry) ?? []) : [];
    if (plan !== null && earlier.length > 0) record.earlier = earlier.slice(-KEPT_EARLIER_MAX);
    if (plan !== null && parsed.named === true) record.named = true;
    return record;
  } catch {
    return null;
  }
}

function keptPlanOf(plan: KeptComposerPlan | undefined): KeptComposerPlan | null {
  const slugs = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((slug) => typeof slug === "string" && KEPT_SLUG.test(slug));
  if (typeof plan?.scope !== "string" || !KEPT_SLUG.test(plan.scope) || !slugs(plan.changes?.skip) || !slugs(plan.changes?.add)) {
    return null;
  }
  const kept: KeptComposerPlan = { scope: plan.scope, changes: { skip: plan.changes.skip, add: plan.changes.add } };
  if (isProjectTypeWord(plan.projectType)) kept.projectType = plan.projectType;
  if ((CREATION_DEPTHS as readonly unknown[]).includes(plan.depth)) kept.depth = plan.depth;
  const settings = keptSettings(plan.settings);
  if (settings !== null) kept.settings = settings;
  if (plan.guardPolicy === "strict" || plan.guardPolicy === "relaxed") kept.guardPolicy = plan.guardPolicy;
  if (typeof plan.at === "string" && !Number.isNaN(Date.parse(plan.at))) kept.at = plan.at;
  return kept;
}

/** The same plan, whenever it was kept. */
function sameKeptPlan(a: KeptComposerPlan, b: KeptComposerPlan): boolean {
  const key = (plan: KeptComposerPlan): string => JSON.stringify([
    plan.scope, [...plan.changes.skip].sort(), [...plan.changes.add].sort(), plan.projectType ?? null, plan.depth ?? null,
    Object.entries(plan.settings ?? {}).sort(([x], [y]) => x.localeCompare(y)), plan.guardPolicy ?? null,
  ]);
  return key(a) === key(b);
}

/** A front compose dispatch for `request` opens a fresh record, replacing any
 *  an earlier composition left, with the project type the scan found as it
 *  dispatched (none when the scan could not say). */
export function openComposerScores(projectDir: string, request: string, scanned?: string | null): void {
  const record: ComposerScores = { request, ...(isProjectTypeWord(scanned) ? { scanned } : {}) };
  try {
    writeRecordFileNoFollow(projectDir, composerScoresRel(projectDir), `${JSON.stringify(record)}\n`);
  } catch {
    // No record: the plan's creation records no scores.
  }
}

/** `ars` keeps its scores only in a record a dispatch opened; with none open
 *  (an in-flight compose, a run by hand) it writes nothing. */
function fillComposerScores(projectDir: string, scores: Record<ArsComponent, number>, method?: ArsMethod): void {
  const open = readComposerScores(projectDir);
  if (open === null) return;
  const record: ComposerScores = {
    request: open.request,
    ...(open.scanned ? { scanned: open.scanned } : {}),
    scores: Object.fromEntries(ARS_COMPONENTS.map((c) => [c, scores[c]])) as Record<ArsComponent, number>,
    ...(method ? { method } : {}),
    ...(open.plan ? { plan: open.plan } : {}),
    ...(open.earlier ? { earlier: open.earlier } : {}),
    ...(open.named ? { named: open.named } : {}),
  };
  try {
    writeRecordFileNoFollow(projectDir, composerScoresRel(projectDir), `${JSON.stringify(record)}\n`);
  } catch {
    // Unwritten: creation records no scores.
  }
}

/** A routed `validate-grid` run that passes keeps its plan in a record a
 *  dispatch opened, with the time it kept it; a different plan moves the one
 *  kept before it to `earlier` and clears the named mark, and the same plan
 *  again keeps its first time. With no record open it writes nothing. */
function keepComposerPlan(projectDir: string, plan: KeptComposerPlan): void {
  const open = readComposerScores(projectDir);
  if (open === null || (open.plan !== undefined && sameKeptPlan(open.plan, plan))) return;
  const { named: _named, ...kept } = open;
  const record: ComposerScores = {
    ...kept,
    plan: { ...plan, at: new Date().toISOString() },
    ...(open.plan ? { earlier: [...(open.earlier ?? []), open.plan].slice(-KEPT_EARLIER_MAX) } : {}),
  };
  try {
    writeRecordFileNoFollow(projectDir, composerScoresRel(projectDir), `${JSON.stringify(record)}\n`);
  } catch {
    // Unwritten: creation takes the stage changes and type the command carries.
  }
}

/** The plans kept for one of `requests` (a creation's request and the one it
 *  was composed from): `shown`, the newest the person replied after (`seen`
 *  says whether they replied since a time; a plan an older version kept counts
 *  as seen), the one their gate showed; `unseen`, the newest plan when it was
 *  kept after that reply; and `named`, whether creation named the shown plan's
 *  approval since. Null when the record belongs to other work or keeps no plan. */
export function keptComposerPlans(
  projectDir: string,
  requests: readonly string[],
  seen: (at: string) => boolean,
): { shown: KeptComposerPlan | null; unseen: KeptComposerPlan | null; named: boolean } | null {
  const record = readComposerScores(projectDir);
  if (record?.plan === undefined || !requests.includes(record.request)) return null;
  return { ...shownAndUnseen(record.plan, record.earlier ?? [], seen), named: record.named === true };
}

/** The plan check's line (skippedNote) for the plan the record keeps last,
 *  worked out again from that plan for Claude Code's plan question box
 *  (composedPlanBoxInput), with the request it was composed for and when it was
 *  kept. Its grid is its scope's with its kept changes, which customPlanBase
 *  took as the difference from the proposal's grid, so the line is the one that
 *  routed run printed (t190 holds the two to the same words). Null when the
 *  record keeps no plan, the plan has no time, or the line would name nothing,
 *  as for a matched plan, which keeps no changes. */
export function keptPlanSkippedNote(projectDir: string): { request: string; at: string; note: string } | null {
  const record = readComposerScores(projectDir);
  const plan = record?.plan;
  if (!record || plan?.at === undefined) return null;
  const base = loadScopeGrid()[plan.scope]?.stages;
  const planned = planWithChanges(plan.scope, plan.changes);
  if (base === undefined || planned.errors.length > 0) return null;
  const skipped = skippedInputs(planned.stages, base, plan.projectType);
  return skipped.length > 0 ? { request: record.request, at: plan.at, note: skippedNote(skipped) } : null;
}

/** Creation named the approval of the plan the person saw for one of
 *  `requests`: once said, a creation typed with that plan's stages is created
 *  as typed, with any setting the person asked for in their own words. */
export function markComposerPlanNamed(projectDir: string, requests: readonly string[]): void {
  const record = readComposerScores(projectDir);
  if (record?.plan === undefined || !requests.includes(record.request) || record.named) return;
  try {
    writeRecordFileNoFollow(projectDir, composerScoresRel(projectDir), `${JSON.stringify({ ...record, named: true })}\n`);
  } catch {
    // Unwritten: the step is said again at the next creation.
  }
}

function shownAndUnseen(
  plan: KeptComposerPlan,
  earlier: readonly KeptComposerPlan[],
  seen: (at: string) => boolean,
): { shown: KeptComposerPlan | null; unseen: KeptComposerPlan | null } {
  const plans = [...earlier, plan];
  let shown = plans.length - 1;
  while (shown >= 0 && plans[shown].at !== undefined && !seen(plans[shown].at as string)) shown--;
  return { shown: plans[shown] ?? null, unseen: shown < plans.length - 1 ? plan : null };
}

/** The plan the composer validated for one of `requests` on `scope` that the
 *  person saw (keptComposerPlans; without `seen`, the plan kept last): the
 *  stage changes creation of the approved plan carries, whatever list was
 *  typed for it, and the project type it was validated for when that is not
 *  the type the scan found as the dispatch opened the record: the composer
 *  plans on the scan's type unless it read the request otherwise, so only a
 *  type it chose over the scan is carried, and creation records it as the
 *  plan's (projectTypeIsPlans). The depth, settings and Guard Policy the gate
 *  showed ride with it. Null when the record belongs to other work, keeps no
 *  plan (one an older version wrote), or the plan they saw runs on another scope. */
export function approvedComposerPlan(
  projectDir: string,
  requests: readonly string[],
  scope: string,
  seen: (at: string) => boolean = () => true,
): ApprovedComposerPlan | null {
  const record = readComposerScores(projectDir);
  if (record?.plan === undefined || !requests.includes(record.request)) return null;
  const plan = shownAndUnseen(record.plan, record.earlier ?? [], seen).shown;
  if (plan === null || plan.scope !== scope) return null;
  const { changes, depth, settings, guardPolicy } = plan;
  const theirs = plan.projectType !== undefined && record.scanned !== undefined && plan.projectType !== record.scanned;
  return {
    changes,
    ...(theirs ? { projectType: plan.projectType } : {}),
    ...(depth ? { depth } : {}),
    ...(settings ? { settings } : {}),
    ...(guardPolicy ? { guardPolicy } : {}),
  };
}
export type ApprovedComposerPlan = Omit<KeptComposerPlan, "scope" | "at">;

/** Whether `typed`, the project type a creation for `requests` on `scope` is
 *  given, is the approved plan's own rather than the person's word: the plan
 *  they saw carries it over the scan's type (approvedComposerPlan), the
 *  creation makes that plan's stage changes, and no type was typed with the
 *  request (requestTypedProjectType). The engine puts the plan's type on the
 *  creation command itself, and an agent may repeat it on the approval, so the
 *  flag alone never says it was theirs. */
export function projectTypeIsPlans(
  projectDir: string,
  requests: readonly string[],
  scope: string,
  typed: string | undefined,
  changes: PlanChanges | undefined,
  seen: (at: string) => boolean,
): boolean {
  if (typed === undefined) return false;
  const plan = approvedComposerPlan(projectDir, requests, scope, seen);
  if (plan?.projectType === undefined || plan.projectType !== typed.toLowerCase()) return false;
  if (!sameStageChanges(plan.changes, changes ?? { skip: [], add: [] })) return false;
  return !requests.some((id) => requestTypedProjectType(projectDir, id));
}

export function sameStageChanges(a: PlanChanges, b: PlanChanges): boolean {
  const same = (x: readonly string[], y: readonly string[]): boolean =>
    new Set(x).size === new Set(y).size && x.every((slug) => y.includes(slug));
  return same(a.skip, b.skip) && same(a.add, b.add);
}

/** The WORKFLOW_STARTED fields for a plan being created for `requests` (its
 *  request id and the one it was composed from): the composer's scores when
 *  the record belongs to that request AND the plan is the grid the composer
 *  last validated, so neither another piece of work nor a plan the person
 *  named after a Reject picks them up. A record for this request is spent
 *  either way. */
export function takeComposerScores(
  projectDir: string,
  requests: readonly string[],
  plannedStages: Record<string, "EXECUTE" | "SKIP">,
): Record<string, string> {
  const record = readComposerScores(projectDir);
  if (record === null || !requests.includes(record.request)) return {};
  try {
    removeRecordFileNoFollow(projectDir, composerScoresRel(projectDir));
  } catch {
    // Left in place, it can match no later request.
  }
  if (record.scores === undefined) return {};
  let proposal: unknown;
  try {
    proposal = JSON.parse(readFileSync(composerProposalPath(projectDir), "utf-8"));
  } catch {
    return {};
  }
  const stages = (proposal as { stages?: unknown } | null)?.stages;
  const grid = stages !== null && typeof stages === "object" && !Array.isArray(stages) ? stages : proposal;
  if (grid === null || typeof grid !== "object" || Array.isArray(grid)) return {};
  const changes = planChangesBetween(plannedStages, grid as Record<string, string>);
  if (changes.skip.length > 0 || changes.add.length > 0) return {};
  const scores = record.scores;
  return {
    "ARS Scores": ARS_COMPONENTS.map((c) => `${c.toUpperCase()} ${scores[c].toFixed(2)}`).join(", "),
    ...(record.method ? { "ARS Method": record.method } : {}),
  };
}

const COMMANDS: Record<string, Handler> = {
  artifacts: () => {
    for (const name of [...artifactsRegistry()].sort()) {
      console.log(name);
    }
  },
  producers: (args) => {
    printSlugs(producersOf(requireArg(args, "artifact")));
  },
  consumers: (args) => {
    printSlugs(consumersOf(requireArg(args, "artifact")));
  },
  topo: () => {
    for (const slug of topoSort(loadGraph())) console.log(slug);
  },
  cycles: (args) => {
    // `cycles` -> full graph; `cycles --scope <name>` -> per-scope sub-DAG.
    const scopeIdx = args.indexOf("--scope");
    const stages =
      scopeIdx >= 0 && args[scopeIdx + 1]
        ? subgraphForScope(args[scopeIdx + 1])
        : loadGraph();
    const cs = findCycles(stages);
    if (cs.length === 0) return;
    for (const c of cs) console.log(c.join(" -> "));
    process.exit(1);
  },
  scope: (args) => {
    printSlugs(subgraphForScope(requireArg(args, "scope")));
  },
  "validate-scope": (args) => {
    const r = validateScope(requireArg(args, "scope"));
    for (const a of r.advisories) console.error(`[advisory] ${a}`);
    if (!r.valid) {
      for (const e of r.errors) console.error(`[error] ${e}`);
      process.exit(1);
    }
  },
  // ars --iae <s> --csu <s> --ve <s> --r <s> --ua <s> [--completed <csv>]
  // [--project-type <bg>] [--method <codekb|fallback>] - the deterministic ARS
  // arithmetic: weighted composite + band labels, the per-stage EV screen
  // against the cost-prior table, nearest stock scopes by grid diff count, and
  // the two gate tables pre-rendered as markdown - all constants read from
  // tools/data/ars-priors.json. The composer scores the five components from
  // evidence, runs this, and copies the output verbatim; a model never does
  // the multiplication. --project-type screens out the stages whose compiled
  // condition restricts them to the other kind of project (greenfield ->
  // reverse-engineering SKIPs) so the mechanical screen cannot contradict a
  // stage's own execution condition; reverse-engineering's project-type role
  // runs it otherwise, whatever CSU scores. --method names the composer's
  // structural evidence source; with the scores it fills the record a front
  // compose dispatch opened (fillComposerScores), and the output never
  // changes because of it. Prints a JSON ArsResult on stdout; exit
  // 1 on out-of-range scores, unknown stage slugs (same typo discipline as
  // validate-grid), or a priors-schema violation. The composite is advisory:
  // nothing deterministic routes on it.
  ars: (args) => {
    const scores = {} as Record<ArsComponent, number>;
    for (const c of ARS_COMPONENTS) {
      const rawScore = requireFlag(args, `--${c}`);
      const v = Number(rawScore);
      if (rawScore.trim() === "" || !Number.isFinite(v) || v < 0 || v > 1) {
        console.error(`ars: --${c} must be a number in [0.00, 1.00] (got "${rawScore}").`);
        process.exit(1);
      }
      if (Number(v.toFixed(2)) !== v) {
        console.error(`ars: --${c} must have at most two decimals (got "${rawScore}").`);
        process.exit(1);
      }
      scores[c] = v;
    }
    const compIdx = args.indexOf("--completed");
    const compRaw = compIdx >= 0 ? args[compIdx + 1] : undefined;
    if (compIdx >= 0 && (compRaw === undefined || compRaw.startsWith("--"))) {
      console.error("ars: --completed requires a comma-separated value.");
      process.exit(1);
    }
    const completed =
      compRaw === undefined
        ? undefined
        : compRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const ptIdx = args.indexOf("--project-type");
    const ptRaw = ptIdx >= 0 ? args[ptIdx + 1] : undefined;
    // Same shape as the --completed guard one screen up: a trailing flag with
    // no value must not fall through to "unset". Silently ignoring it would
    // report EXECUTE for a stage the caller believes the screen excluded.
    // (A flag-as-value, `--project-type --completed x`, is already rejected by
    // the enum check below, which names what it read.)
    if (ptIdx >= 0 && ptRaw === undefined) {
      console.error("ars: --project-type requires a value (brownfield or greenfield).");
      process.exit(1);
    }
    let projectType: ArsProjectType | undefined;
    if (ptRaw !== undefined) {
      const lowered = ptRaw.toLowerCase();
      if (lowered !== "brownfield" && lowered !== "greenfield") {
        console.error(`ars: --project-type must be brownfield or greenfield (got "${ptRaw}").`);
        process.exit(1);
      }
      projectType = lowered;
    }
    const methodIdx = args.indexOf("--method");
    const methodRaw = methodIdx >= 0 ? args[methodIdx + 1] : undefined;
    if (methodIdx >= 0 && methodRaw !== "codekb" && methodRaw !== "fallback") {
      console.error(`ars: --method must be codekb or fallback (got ${methodRaw === undefined ? "no value" : `"${methodRaw}"`}).`);
      process.exit(1);
    }
    const result = computeArs(scores, { completed, projectType });
    fillComposerScores(resolveProjectDir(), scores, methodRaw as ArsMethod | undefined);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  },
  // validate-grid [--proposal <path>] [--strict] [--project-type <bg>]
  // [--keywords <csv>] [--report] [--matched <stock> | --custom] - validate an ARBITRARY
  // {slug: EXECUTE|SKIP} grid
  // (the composer's proposal JSON; also accepts a { stages: {...} } wrapper
  // matching a scope-grid entry). Without --proposal it reads the file the
  // composer writes, composerProposalPath. Lenient mode mirrors validate-scope
  // (off-path producer of a required consume = advisory); --strict is the
  // recompose mode that REJECTS a starved required input. --keywords checks
  // each granted keyword against the keywords existing scopes already have
  // (the same loadScopeMapping data the plan proposal step lists as hints): a
  // shared one is an advisory naming the other plans, and the grid still
  // validates. Prints a JSON ScopeValidation on stdout; exit 1
  // iff invalid - callers branch on the exit code and read the reasons off
  // stdout.
  "validate-grid": (args) => {
    const explicitProposal = args.includes("--proposal");
    const proposalPath = explicitProposal
      ? requireFlag(args, "--proposal")
      : composerProposalPath(resolveProjectDir());
    const strict = args.includes("--strict");
    const matchedIdx = args.indexOf("--matched");
    const matched = matchedIdx >= 0 ? args[matchedIdx + 1] : undefined;
    const custom = args.includes("--custom");
    if (matchedIdx >= 0 && (matched === undefined || matched.startsWith("--"))) {
      console.error("validate-grid: --matched requires <stock-scope>.");
      process.exit(1);
    }
    if (matched !== undefined && custom) {
      console.error("validate-grid: pass --matched <stock-scope> or --custom, not both.");
      process.exit(1);
    }
    const kwIdx = args.indexOf("--keywords");
    const kwRaw = kwIdx >= 0 ? args[kwIdx + 1] : undefined;
    if (kwIdx >= 0 && (kwRaw === undefined || kwRaw.startsWith("--"))) {
      console.error("validate-grid: --keywords requires a comma-separated value.");
      process.exit(1);
    }
    const ptIdx = args.indexOf("--project-type");
    const ptRaw = ptIdx >= 0 ? args[ptIdx + 1] : undefined;
    let projectType: "brownfield" | "greenfield" | undefined;
    if (ptRaw !== undefined) {
      const lowered = ptRaw.toLowerCase();
      if (lowered !== "brownfield" && lowered !== "greenfield") {
        console.error(
          `validate-grid: --project-type must be brownfield or greenfield (got "${ptRaw}").`
        );
        process.exit(1);
      }
      projectType = lowered;
    }
    let parsed: unknown;
    try {
      // A proposal piped in (`--proposal /dev/stdin` or `-`) is read from the
      // command's own input to its end, whatever kind of pipe carries it.
      const fromStdin = proposalPath === "/dev/stdin" || proposalPath === "-";
      parsed = JSON.parse(agentFileText(readFileSync(fromStdin ? 0 : proposalPath)));
    } catch (err) {
      console.error(
        `validate-grid: cannot read ${proposalPath}: ${errorMessage(err)}` +
          (explicitProposal
            ? ""
            : ". Write the grid to the proposalPath that `workspace detect --json` prints, or pass --proposal <path>."),
      );
      process.exit(1);
    }
    // Accept either the bare {slug: action} map or a {stages: {...}} wrapper
    // (the shape of a scope-grid.json entry / the composer's proposal.grid).
    const obj = parsed as Record<string, unknown>;
    const gridRaw =
      obj !== null && typeof obj === "object" && typeof obj.stages === "object" && obj.stages !== null
        ? (obj.stages as Record<string, unknown>)
        : obj;
    if (gridRaw === null || typeof gridRaw !== "object" || Array.isArray(gridRaw)) {
      console.error(
        "validate-grid: proposal must be a JSON object of {\"<stage-slug>\": \"EXECUTE\"|\"SKIP\"} (or {stages: {...}})."
      );
      process.exit(1);
    }
    const grid: Record<string, string> = {};
    for (const [slug, action] of Object.entries(gridRaw)) grid[slug] = String(action);
    const r = validateGrid(grid, { strict, projectType });
    // A code-findings report is a fix: its stock match, and a custom plan's
    // base, come only from the fix scopes, never from a lighter scope whose
    // grid happens to sit nearer (express has no reviewers or plan approval).
    const report = args.includes("--report");
    const nearestAll = r.nearest_stock ?? [];
    if (report) {
      r.nearest_stock = nearestAll.filter((row) => REPORT_FIX_SCOPES.includes(row.scope));
      if (matched !== undefined && !REPORT_FIX_SCOPES.includes(matched)) {
        r.errors.push(
          `A code-findings report runs on ${REPORT_FIX_SCOPES.join(" or ")}, so it cannot be matched to "${matched}". ` +
            "Adopt the nearest of those, or propose it as custom.",
        );
      }
    }
    if (kwRaw !== undefined) {
      const granted = kwRaw.split(",").map((k) => k.trim()).filter(Boolean);
      // A hint another plan already has is a note; the grid still validates.
      for (const note of keywordCollisions(granted)) r.advisories.push(note);
    }
    // The composer's Guard Policy proposal rides with the grid: `--guard-policy
    // <value>` (retired spelling `--change-control`) or a `guardPolicy` member
    // (retired `changeControl`) beside `stages`. It must be one of the three
    // values, and a memory layer that declares strict refuses a relaxed or off
    // proposal here, before the gate, naming that file.
    const gpIdx = args.indexOf("--guard-policy");
    const legacyIdx = args.indexOf("--change-control");
    const ccIdx = gpIdx >= 0 ? gpIdx : legacyIdx;
    const ccFlag = gpIdx >= 0 ? "--guard-policy" : "--change-control";
    if (gpIdx < 0 && legacyIdx >= 0) noteGuardPolicyRename();
    const ccRaw =
      ccIdx >= 0
        ? args[ccIdx + 1]
        : typeof obj.guardPolicy === "string"
          ? obj.guardPolicy
          : typeof obj.changeControl === "string"
            ? obj.changeControl
            : undefined;
    if (ccIdx >= 0 && (ccRaw === undefined || ccRaw.startsWith("--"))) {
      console.error(`validate-grid: ${ccFlag} requires <strict|relaxed|off>.`);
      process.exit(1);
    }
    if (ccRaw !== undefined) {
      const changeControl = parseGuardPolicy(ccRaw);
      if (changeControl === null) {
        r.errors.push(
          `Guard Policy must be one of: ${GUARD_POLICY_VALUES.join(", ")} (got "${ccRaw}").`,
        );
      } else {
        r.change_control = changeControl;
        r.guard_policy = changeControl;
        if (changeControl !== "strict") {
          const projectDir = resolveProjectDir();
          const intentIdx = args.indexOf("--intent");
          const spaceIdx = args.indexOf("--space");
          const memoryStrict = memoryGuardPolicyDeclarations(projectDir, {
            intent: intentIdx >= 0 ? args[intentIdx + 1] : undefined,
            space: spaceIdx >= 0 ? args[spaceIdx + 1] : undefined,
          }).find((declaration) => declaration.value === "strict");
          if (memoryStrict) r.errors.push(guardPolicyMemoryStrictRefusal(memoryStrict));
        }
      }
    }
    // The composer's scope settings ride the same way, as a `scopeSettings`
    // member beside `stages`. Once they pass, the summary's off list names what
    // they switch off, as a stock scope's summary does.
    if (obj.scopeSettings !== undefined) {
      const checked = validateScopeSettings(obj.scopeSettings);
      r.errors.push(...checked.errors);
      if (checked.settings !== null) {
        r.scope_settings = checked.settings;
        if (r.summary) r.summary.off = scopeSettingsOffList(checked.settings.review_cap, checked.settings);
        r.advisories.push(...killSwitchAdvisories(checked.settings));
      }
    }
    if (matched === undefined) {
      const start = customPlanStart();
      if (start !== null) r.custom_start = start;
    }
    const startScope = matched ?? r.nearest_stock?.[0]?.scope;
    const stockStart = startScope === undefined ? null : matchedPlanStart(startScope);
    if (stockStart !== null) r.matched_start = stockStart;
    if (matched !== undefined || custom) {
      const routeErrors = composerProposalErrors(
        matched ?? null,
        { scopeSettings: obj.scopeSettings !== undefined, guardPolicy: ccRaw !== undefined },
        r.guard_policy ?? null,
        nearestAll,
        r.scope_settings ?? null,
      );
      r.errors.push(...routeErrors);
      // A custom plan names its own depth: its base is picked by grid distance
      // and Guard Policy, so the base's depth may not be the one it needs.
      const depthWord = typeof obj.depth === "string" ? obj.depth.trim().toLowerCase() : "";
      const planDepth = (["minimal", "standard", "comprehensive"] as const).find((word) => word === depthWord);
      if (matched === undefined && planDepth === undefined) {
        r.errors.push("A custom proposal must carry its depth: a depth member of minimal, standard, or comprehensive.");
      }
      const base = routeErrors.length === 0 && matched === undefined && r.guard_policy !== undefined && planDepth !== undefined
        ? customPlanBase(grid, r.guard_policy, r.nearest_stock ?? [], planDepth, projectType)
        : null;
      if (base !== null && "error" in base) r.errors.push(base.error);
      if (base !== null && !("error" in base)) {
        const planApproval = planApprovalLoweringError(base.scope, r.scope_settings ?? null);
        if (planApproval !== null) r.errors.push(planApproval);
      }
      if (r.errors.length === 0 && routeErrors.length === 0 && r.scope_settings !== undefined) {
        r.routing = matched === undefined ? "custom" : "matched";
        if (matched !== undefined) {
          r.matched_scope = matched;
          r.creation_settings = creationSettingsFor(matched, r.scope_settings);
        } else if (base !== null && !("error" in base)) {
          r.base_scope = base.scope;
          r.plan_changes = base.changes;
          const skipped = skippedInputs(grid, loadScopeGrid()[base.scope]?.stages ?? {}, projectType);
          if (skipped.length > 0 && r.summary) {
            r.summary.skipped_inputs = skipped;
            r.summary.skipped_note = skippedNote(skipped);
          }
          r.creation_settings = creationSettingsFor(base.scope, r.scope_settings);
          const baseDepth = (loadScopeMapping()[base.scope]?.depth ?? "").toLowerCase();
          if (planDepth !== undefined && planDepth !== baseDepth) r.creation_depth = planDepth;
        }
      }
    }
    r.valid = r.errors.length === 0;
    if (r.valid && r.routing !== undefined) {
      const kept = r.routing === "matched" ? r.matched_scope : r.base_scope;
      if (kept !== undefined) {
        const raised = r.guard_policy !== undefined && r.guard_policy !== scopeGuardPolicyDefault(kept) &&
          guardPolicyAtLeast(r.guard_policy, scopeGuardPolicyDefault(kept));
        const plan: KeptComposerPlan = {
          scope: kept,
          changes: r.plan_changes ?? { skip: [], add: [] },
          ...(projectType ? { projectType } : {}),
          ...(r.creation_depth ? { depth: r.creation_depth } : {}),
          ...(r.creation_settings && Object.keys(r.creation_settings).length > 0 ? { settings: r.creation_settings } : {}),
          ...(raised ? { guardPolicy: r.guard_policy } : {}),
        };
        keepComposerPlan(resolveProjectDir(), plan);
        // Read from the plan creation reads, so the offer names the depth created.
        const depth = composedPlanDepth(plan);
        if (depth !== undefined && r.summary) r.summary.depth = depth;
      }
    }
    // The plan offer's line says the summary's stage and approval counts, and
    // the work is created with the stages after Initialization. The counts of
    // the whole grid take Initialization in, so the printed summary leaves them
    // out and the line has one stage count to say.
    const printed: Record<string, unknown> = { ...r };
    if (r.summary) {
      const { total: _total, execute: _execute, skip: _skip, ...offered } = r.summary;
      printed.summary = offered;
    }
    process.stdout.write(`${JSON.stringify(printed, null, 2)}\n`);
    if (!r.valid) process.exit(1);
  },
  compile: (args) => {
    if (args.includes("--check")) return runCompileCheck();
    // Concurrency-safe write per the explainer's "from day one" stance:
    //   - withAuditLock serialises concurrent compiles. The second waits
    //     for the first; both run against fresh source state.
    //   - writeFileAtomic (temp + POSIX rename) means readers always see
    //     either the previous output or the new one, never a half-written
    //     file. Crash mid-write leaves stage-graph.json intact.
    // Both compiled artifacts (stage-graph.json + the transposed
    // scope-grid.json) are derived from the same in-memory stages and
    // written under the one lock so they never diverge.
    const pd = resolveProjectDir();
    requireInstalledHarness(pd);
    const writeCompiledGraph = (): void => writeCompiledGraphLocked(pd);
    const inheritedOwnerRaw = process.env.AIDLC_WORKSPACE_LOCK_OWNER_PID;
    if (inheritedOwnerRaw !== undefined) {
      const inheritedOwner = Number(inheritedOwnerRaw);
      if (
        inheritedOwner !== process.ppid ||
        !auditLockOwnedByProcess(pd, inheritedOwner)
      ) {
        throw new Error(
          "Refusing inherited workspace lock: the declared owner is not this process's live parent lock holder."
        );
      }
      writeCompiledGraph();
    } else {
      withAuditLock(pd, writeCompiledGraph);
    }
  },
  resolve: (args) => {
    // resolve <scope> - emit the active scope's plan (.aidlc-engine/plan.json) to
    // the project dir. The plan is the EXECUTE/SKIP slice for the scope,
    // derived from the compiled grid (the same transpose runtime reads).
    // Feature-flagged via AIDLC_GRAPH_RESOLVE=1 so it ships
    // behind a gate until the orchestrator opts into engine-side resolution.
    if (process.env.AIDLC_GRAPH_RESOLVE !== "1") {
      console.error(
        "aidlc-graph resolve is gated behind AIDLC_GRAPH_RESOLVE=1 (rollout flag)."
      );
      process.exit(1);
    }
    const scope = requireArg(args, "scope");
    const plan = resolvePlanForScope(scope);
    const pd = resolveProjectDir();
    const outPath =
      process.env.AIDLC_PLAN_PATH ?? planFilePath(pd);
    const planJson = `${JSON.stringify(plan, null, 2)}\n`;
    if (args.includes("--stdout")) {
      process.stdout.write(planJson);
      return;
    }
    refuseEngineObserverWrite("writeFileAtomic");
    if (process.env.AIDLC_PLAN_PATH === undefined) {
      mkdirSync(dirname(outPath), { recursive: true });
    }
    writeFileAtomic(outPath, planJson);
    console.log(outPath);
  },
  export: (args) => {
    const json = canonicalExportJson(exportBundle());
    if (args.includes("--check")) {
      const fixturePath = exportFixturePath();
      let expected: string;
      try {
        expected = readFileSync(fixturePath, "utf-8");
      } catch {
        console.error(`export --check: fixture not found at ${fixturePath}`);
        process.exit(1);
      }
      if (json !== expected) {
        console.error(
          `export --check: bundle drift vs ${fixturePath}. ` +
            `Regenerate with: ${
              aidlcToolInvocation("graph", undefined, false)
            } export > ${fixturePath}`
        );
        process.exit(1);
      }
      return;
    }
    // process.stdout.write preserves the emitter's canonical trailing
    // newline exactly. console.log would add a second newline, breaking
    // byte-parity between `export > file` and `export --check` against
    // that file.
    process.stdout.write(json);
  },
};

/** Resolve the designer-export fixture path. Mirrors stageGraphPath()'s
 *  env-var seam pattern so tests can point `export --check` at a tempfile
 *  without mutating the real fixture. Repo-root is 4 levels up from
 *  dist/claude/.claude/tools/ (tools → .claude → claude → dist → root). */
function exportFixturePath(): string {
  const envPath = process.env.AIDLC_EXPORT_FIXTURE;
  if (envPath) return envPath;
  const repoRoot = join(__FILE_DIR, "..", "..", "..", "..");
  return join(repoRoot, "tests", "fixtures", "designer-export", "export.json");
}

function printHelp(): void {
  const available = Object.keys(COMMANDS).sort().join(", ");
  console.log(`Usage: aidlc-graph <subcommand>

Subcommands:
  ${available}
  --help, -h     Show this message

Common forms:
  aidlc-graph artifacts                List all artifact slugs
  aidlc-graph producers <artifact>     Stages producing an artifact
  aidlc-graph consumers <artifact>     Stages consuming an artifact
  aidlc-graph topo                     Topological sort of full graph
  aidlc-graph cycles                   Cycle check on full graph
  aidlc-graph cycles --scope <name>    Cycle check on scope sub-DAG
  aidlc-graph scope <name>             Stages on a scope's path
  aidlc-graph validate-scope <name>    Validate scope dependencies
  aidlc-graph validate-grid [--proposal <path>] [--strict] [--project-type <t>] [--keywords <csv>] [--report] [--matched <stock> | --custom]
                                       Validate an arbitrary EXECUTE/SKIP grid
                                       (no --proposal reads the proposalPath detect --json prints;
                                       --strict rejects a starved required input;
                                       --keywords notes a keyword another scope has, as an advisory;
                                       --report matches a code-findings report to bugfix or security-patch only)
  aidlc-graph ars --iae <s> --csu <s> --ve <s> --r <s> --ua <s> [--completed <csv>] [--project-type <t>]
                                       Deterministic ARS arithmetic: composite + bands,
                                       per-stage EV screen, nearest stock scopes, and the
                                       two gate tables (data: tools/data/ars-priors.json)
  aidlc-graph compile                  Regenerate stage-graph.json + scope-grid.json from YAML
  aidlc-graph compile --check          CI drift guard (exit 1 on mismatch)
  aidlc-graph resolve <name>           Emit .aidlc-engine/plan.json for a scope (AIDLC_GRAPH_RESOLVE=1)
  aidlc-graph export                   Emit designer-facing bundle (stdout)
  aidlc-graph export --check           CI drift guard against fixture

See https://awslabs.github.io/aidlc-workflows/reference/16-artifact-vocabulary/ for artifact rules.`);
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...args] = argv;
  if (cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  if (cmd === undefined) {
    // No subcommand — print usage hint to stderr and exit 1. t63 asserts
    // this shape (stderr-only, mentions "artifacts" to aid discovery).
    const available = Object.keys(COMMANDS).sort().join(", ");
    console.error(
      `Usage: aidlc-graph <subcommand>. Valid: ${available}. Run with --help for detail.`
    );
    process.exit(1);
  }
  const handler = COMMANDS[cmd];
  if (!handler) {
    const available = Object.keys(COMMANDS).sort().join(", ");
    console.error(
      `Unknown subcommand: ${cmd}. Valid: ${available}`
    );
    process.exit(1);
  }
  try {
    await handler(args);
  } catch (err) {
    console.error(`aidlc-graph ${cmd}: ${errorMessage(err)}`);
    process.exit(1);
  }
}

if (import.meta.main) void main(process.argv.slice(2));
