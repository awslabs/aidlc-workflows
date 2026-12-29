// fixtures.ts - project-scaffolding helpers.
//
// Project-creation / teardown helpers so the SDK harness can build
// and tear down temp AIDLC projects from TypeScript:
//   - createTestProject() seeds the per-intent workspace shell
//   - seedStateFile()
//   - seedAuditFile()
//   - resetAidlcEnv()
//   - cleanupTestProject()
//   - setupIntegrationProject()
//   - sedReplaceInFile() (portable in-place edit)
//
// The SDK driver (sdk-drive.ts driveAidlc) owns live Claude execution.
//
// Path layout (resolved from tests/harness/):
//   REPO_ROOT    = tests/harness/../..            (the worktree root)
//   AIDLC_SRC    = <REPO_ROOT>/dist/claude/.claude
//   FIXTURES_DIR = <REPO_ROOT>/tests/fixtures

import { execFileSync, spawnSync } from "node:child_process";
import {
  remainingCleanupTimeoutMs,
  NATIVE_STARTUP_TIMEOUT_MS,
  NATIVE_PROCESS_CLEANUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "./test-budget.ts";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as AidlcLib from "../../core/tools/aidlc-lib.ts";
import { extractMarkdownSection } from "../../core/tools/aidlc-markdown.ts";
import { seedCustomHarness } from "./custom-harness.ts";
import type { ShippedHarnessName } from "./harness-matrix.ts";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const requireHere = createRequire(import.meta.url);
export const REPO_ROOT = join(HARNESS_DIR, "..", "..");
export const AIDLC_SRC = join(REPO_ROOT, "dist", "claude", ".claude");

// The per-intent WORKSPACE layout the fixtures seed. A fixture project gets a
// SEED-style shell (aidlc/active-space + spaces/default/) plus ONE default
// intent record so the path helpers resolve the record dir rather than the
// bare space root. The slug is fixed + SLUG_RE-valid and the directory suffix
// is all-hex; the registry binds it to the UUID through dirName. Tests resolve
// the seeded paths via seededRecordDir()/seededStateFile() below (or import
// recordDirFor from sdk-drive.ts) instead of hardcoding aidlc-docs/.
export const DEFAULT_SPACE = "default";
// Retain the seeded record's 16-hex directory suffix; the registry's
// explicit dirName joins it to the UUID. Bolt names use the independent 8-hex
// idSuffix(uuid), resolved by fixtureIntentId8 rather than this record dirname.
export const DEFAULT_INTENT_UUID = "00000000-0000-7000-8000-000000000001";
const DEFAULT_RECORD_ID8 = DEFAULT_INTENT_UUID.replace(/-/g, "").slice(-16);
export const DEFAULT_RECORD_DIR = `fixture-${DEFAULT_RECORD_ID8}`;
// A FIXED per-clone audit-shard token seeded into every fixture project's
// gitignored aidlc/.aidlc-engine/clone-id. Pinning it makes the audit shard a spawned
// tool resolves (auditShardName = `<host>-<clone>.md`) DETERMINISTIC, so a test
// that pre-seeds a shard header or reads back a specific shard agrees with the
// subprocess. On a real project the token is minted + gitignored per clone; a
// fixture wants it stable across the test process and the tools it spawns.
export const FIXTURE_CLONE_ID = "fixturecloneid01";
// The method ("memory") ships at the dist tree ROOT (beside .claude/),
// at aidlc/spaces/default/memory/. A fixture project must copy this alongside
// .claude/ so the resolver's default (join(<harness>/tools, "..", "..",
// aidlc/spaces/default/memory)) finds the rule layers.
export const AIDLC_MEMORY_SRC = join(REPO_ROOT, "dist", "claude", "aidlc");
export const FIXTURES_DIR = join(REPO_ROOT, "tests", "fixtures");

// AI-DLC's own rules for every agent: one section of the stage protocol, which
// a step hands first and the engine's copy of org.md starts with.
export const AGENT_RULES_HEADING = "## Rules every agent follows";
export const STAGE_PROTOCOL_SRC = join(REPO_ROOT, "core", "aidlc-common", "protocols", "stage-protocol.md");

/** The section as a step hands it: its heading, then its body, LF endings. */
export function agentRulesText(protocol: string = readFileSync(STAGE_PROTOCOL_SRC, "utf-8")): string {
  const body = extractMarkdownSection(protocol, AGENT_RULES_HEADING).replace(/\r\n/g, "\n").trimEnd();
  if (body.trim() === "") throw new Error("the stage protocol has no Rules every agent follows section");
  return `${AGENT_RULES_HEADING}\n${body}\n`;
}

/** The label the section is handed under, for a harness folder. */
export function agentRulesLabel(harnessDir: string): string {
  return `${harnessDir}/aidlc-common/protocols/stage-protocol.md#rules-every-agent-follows`;
}

/** The engine's copy of a memory file of `space`: its first line, then for
 *  org.md the section and a blank line, then `text` (the file without the
 *  copy of the section it may carry). */
export function memoryCopyText(space: string, rel: string, text: string): string {
  return rel === "org.md"
    ? `<!-- AI-DLC keeps this copy in step with aidlc/spaces/${space}/memory/org.md: first its own rules for its agents, ` +
        `then that file. Edit that file for your own rules; this copy is replaced. -->\n${agentRulesText()}\n${text}`
    : `<!-- AI-DLC keeps this copy in step with aidlc/spaces/${space}/memory/${rel}. Edit that file; this copy is replaced. -->\n${text}`;
}

/** What AI-DLC writes after the authored org.md in a new project's: the note
 *  and the copy of the section it carries for an older AI-DLC. */
export function carriedAgentRulesText(): string {
  const authored = readFileSync(join(REPO_ROOT, "core", "memory", "org.md"), "utf-8");
  const shipped = readFileSync(join(AIDLC_MEMORY_SRC, "spaces", "default", "memory", "org.md"), "utf-8");
  if (!shipped.startsWith(authored)) throw new Error("the shipped org.md does not start with the authored one");
  const tail = shipped.slice(authored.length);
  if (!tail.includes(agentRulesText())) throw new Error("the shipped org.md carries no copy of the section");
  return tail;
}

/** A few rules of the team's own, about 8 KB in the space's project.md, for the
 *  cases written for a step whose rules come in parts ahead of it: with them
 *  the steps those cases drive no longer fit their rules beside them. A step
 *  smaller than theirs may still take its rules in one message. */
export function addTeamRules(proj: string, space = DEFAULT_SPACE): void {
  const line = "- Keep every exported function documented with its failure modes and its callers.\n";
  appendFileSync(join(proj, "aidlc", "spaces", space, "memory", "project.md"), `\n## Team practices\n\n${line.repeat(100)}`);
}

export const RETRYABLE_RM_CODES = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);

function resetSelectionSensitiveCaches(): void {
  // fixtures.ts is imported by sandbox tests that copy no core/ tree, so core/
  // cannot be a module-load-time dependency.
  const graph = requireHere(
    "../../core/tools/aidlc-graph.ts",
  ) as typeof import("../../core/tools/aidlc-graph.ts");
  const lib = requireHere(
    "../../core/tools/aidlc-lib.ts",
  ) as typeof import("../../core/tools/aidlc-lib.ts");

  graph.__resetGraphCache();
  lib._resetStageGraphForTests();
  lib._resetScopeMappingForTests();
  lib._resetAgentsForTests();
  lib._resetHarnessDataForTests();
}

export function withEnvAndFreshCaches<T>(
  env: Record<string, string | undefined>,
  fn: () => T,
): T {
  const prior = new Map<string, string | undefined>();
  for (const key of Object.keys(env)) prior.set(key, process.env[key]);
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetSelectionSensitiveCaches();
  try {
    return fn();
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetSelectionSensitiveCaches();
  }
}

/**
 * Unset AIDLC-related env vars that a developer's shell (or a prior test) may
 * have leaked, so fixture-defined defaults aren't shadowed.
 */
export function resetAidlcEnv(): void {
  delete process.env.AWS_AIDLC_DEFAULT_SCOPE;
  delete process.env.AIDLC_SKIP_SOURCE_FRESHNESS;
}

/**
 * Create a bare temp project dir seeded with the per-intent workspace shell
 * (aidlc/active-space + spaces/default/ + one default intent record). On Windows
 * (Git Bash / MSYS) the raw mkdtemp path is a POSIX path native Bun cannot
 * resolve; cygpath -m rewrites it to an absolute Windows path with forward
 * slashes that both Git Bash and native Bun understand and that round-trips
 * through JSON.
 *
 * Canonicalise the path (realpathSync) before returning — on macOS mkdtemp
 * hands back /tmp/... or /var/folders/... but those are symlinks to
 * /private/tmp/... and /private/var/folders/..., and the app records the
 * resolved path (the realpath) in fields like state's Project Root. Returning
 * the canonical form here means a caller comparing app-written paths to this
 * value compares equal. Reading/writing/cleanup are unaffected (the symlink
 * resolves transparently either way). Mirrors setupWorktreeFixture's realpath
 * step below.
 */
export function createTestProject(): string {
  const base = process.env.TMPDIR || tmpdir();
  let proj = mkdtempSync(join(base, "aidlc-test-"));
  // Canonicalise so app-written paths (e.g. state Project Root) compare equal
  // (macOS /tmp -> /private/tmp, /var -> /private/var).
  try {
    proj = realpathSync(proj);
  } catch {
    /* keep the raw path */
  }
  seedWorkspaceShell(proj);
  proj = toPortablePath(proj);
  return proj;
}

export function seedAidlcMemory(proj: string): void {
  if (existsSync(AIDLC_MEMORY_SRC)) {
    cpSync(AIDLC_MEMORY_SRC, join(proj, "aidlc"), { recursive: true });
  }
}

/**
 * Create a project suitable for an orchestration path that can reach
 * run-stage. The baseline createTestProject intentionally leaves memory empty
 * for first-install and memory-lifecycle tests.
 */
export function createOrchestrationTestProject(): string {
  const proj = createTestProject();
  seedAidlcMemory(proj);
  return proj;
}

export interface OrchestrateTestResult {
  status: number;
  stdout: string;
  stderr: string;
  out: string;
  directive: Record<string, unknown> | null;
  steering: Record<string, unknown>[];
}

/**
 * Spawn `next`, silently consume deterministic load-steering continuations,
 * and return the first non-steering directive. Engine contract tests can
 * then keep asserting the routing result while t248 owns the transport details.
 */
export function runOrchestrateNext(
  tool: string,
  proj: string,
  args: string[] = [],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
  } = {},
): OrchestrateTestResult {
  let command = ["next", "--project-dir", proj, ...args];
  let stderr = "";
  const steering: Record<string, unknown>[] = [];

  for (let attempts = 0; attempts < 1_000; attempts++) {
    const res = spawnSync(process.execPath, [tool, ...command], {
      encoding: "utf-8",
      cwd: options.cwd,
      env: options.env,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "fixture orchestration" }),
    });
    const stdout = res.stdout ?? "";
    stderr += res.stderr ?? "";
    let directive: Record<string, unknown> | null = null;
    try {
      directive = JSON.parse(stdout.trim()) as Record<string, unknown>;
    } catch {
      // Preserve the real process result so the caller's existing assertion
      // reports the malformed or empty output.
    }

    if (directive?.kind !== "load-steering") {
      return {
        status: res.status ?? -1,
        stdout,
        stderr,
        out: `${stdout}${stderr}`,
        directive,
        steering,
      };
    }

    steering.push(directive);
    const token = directive.receipt;
    if (typeof token !== "string" || token.length === 0) {
      return {
        status: res.status ?? -1,
        stdout,
        stderr,
        out: `${stdout}${stderr}`,
        directive,
        steering,
      };
    }
    command = ["continue", token, "--project-dir", proj];
  }

  const message = "steering continuation limit exceeded";
  return {
    status: -1,
    stdout: "",
    stderr: `${stderr}${message}\n`,
    out: `${stderr}${message}\n`,
    directive: null,
    steering,
  };
}

/**
 * The absolute intents dir for a space: `<proj>/aidlc/spaces/<space>/intents`.
 */
export function intentsDirOf(proj: string, space = DEFAULT_SPACE): string {
  return join(proj, "aidlc", "spaces", space, "intents");
}

/**
 * Takes every repo addition's snapshot (the `Source Baseline Addition` an
 * INTENT_REPOS_CHANGED row names) off this machine, as on a machine the add did
 * not run on; the rows still name them. Returns how many files went.
 */
export function dropRepoBaselineAdditions(proj: string): number {
  const named = new Set<string>();
  for (const file of new Bun.Glob("**/audit/*.md").scanSync({ cwd: proj, dot: true })) {
    for (const hit of readFileSync(join(proj, file), "utf-8").matchAll(/^\*\*Source Baseline Addition\*\*: sha256:([0-9a-f]{12})/gm)) {
      named.add(hit[1]);
    }
  }
  let dropped = 0;
  for (const hash of named) {
    for (const file of new Bun.Glob(`**/baseline-${hash}.tsv`).scanSync({ cwd: proj, dot: true })) {
      rmSync(join(proj, file));
      dropped++;
    }
  }
  return dropped;
}

/** Which piece of work and stage a learnings selections file is bound to. */
export interface LearningsSelectionsBinding {
  space: string;
  intent: string | null;
  stage_slug: string;
}

/**
 * Where `learnings surface` names the selections file for a space, intent, and
 * stage: the only place `persist` reads it (#1592). The record's engine folder,
 * or with no intent record the space's intents engine folder.
 */
export function learningsSelectionsPath(proj: string, binding: LearningsSelectionsBinding): string {
  const intents = intentsDirOf(proj, binding.space);
  const root = binding.intent === null ? intents : join(intents, binding.intent);
  return join(root, ".aidlc-engine", "learnings", `${binding.stage_slug}-selections.json`);
}

/** Write a learnings selections file at that path and return the path. */
export function writeLearningsSelections(
  proj: string,
  selections: LearningsSelectionsBinding & { [field: string]: unknown },
): string {
  const path = learningsSelectionsPath(proj, selections);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(selections), "utf-8");
  return path;
}

/**
 * The default intent's RECORD directory a fixture seeds:
 * `<proj>/aidlc/spaces/default/intents/<DEFAULT_RECORD_DIR>`. The data-path
 * helpers (seededStateFile/seededAuditDir) resolve under this; the chokepoint
 * seeders write here. Mirrors the per-intent layout the engine writes. (Named
 * seededRecordDir to avoid colliding with sdk-drive.ts recordDirFor and the many
 * test-local recordDirOf helpers that resolve from live cursors instead.)
 */
export function seededRecordDir(proj: string, space = DEFAULT_SPACE): string {
  return join(intentsDirOf(proj, space), DEFAULT_RECORD_DIR);
}

/** Resolve the active fixture intent through the same registry identity as Bolt tools. */
export function fixtureIntentId8(projectDir: string, intent?: string, space?: string): string {
  const lib = requireHere(
    "../../core/tools/aidlc-lib.ts",
  ) as typeof AidlcLib;
  const selection = lib.resolveWorkflowSelection(projectDir, { intent, space });
  const uuid = lib.intentUuidForSelection(projectDir, selection);
  if (!uuid) throw new Error(`Fixture intent has no registry identity: ${projectDir}`);
  return lib.idSuffix(uuid);
}

/** The seeded space-level codekb directory for a repository. */
export function seededCodekbDir(
  proj: string,
  repo = basename(proj),
  space = DEFAULT_SPACE,
): string {
  return join(proj, "aidlc", "spaces", space, "codekb", repo);
}

/** The seeded state file path: `<record>/aidlc-state.md`. */
export function seededStateFile(proj: string, space = DEFAULT_SPACE): string {
  return join(seededRecordDir(proj, space), "aidlc-state.md");
}

/** The seeded audit SHARD DIR path: `<record>/audit`. */
export function seededAuditDir(proj: string, space = DEFAULT_SPACE): string {
  return join(seededRecordDir(proj, space), "audit");
}

/**
 * The DETERMINISTIC audit shard path a spawned tool resolves in a fixture
 * project: `<record>/audit/<host-slug>-<FIXTURE_CLONE_ID>.md`. Mirrors
 * auditShardName() in aidlc-record-core.ts (hostname slugified + the pinned clone token).
 * A test that pre-seeds an audit header or reads a single shard should target
 * THIS path so it agrees with the tool's own resolution.
 */
export function seededAuditShard(proj: string, space = DEFAULT_SPACE): string {
  const host =
    hostname()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "host";
  return join(seededAuditDir(proj, space), `${host}-${FIXTURE_CLONE_ID}.md`);
}

export interface BoltDagUnit {
  name: string;
  kind?: string;
  depends_on?: string[];
}

export function seedBoltDag(
  proj: string,
  units: Array<string | BoltDagUnit>,
  batches?: string[][],
): void {
  const normalized = units.map((unit) =>
    typeof unit === "string"
      ? { name: unit, depends_on: [] }
      : { ...unit, depends_on: unit.depends_on ?? [] }
  );
  writeFileSync(
    join(seededRecordDir(proj), "runtime-graph.json"),
    `${JSON.stringify(
      {
        bolt_dag: {
          units: normalized,
          batches: batches ?? [normalized.map((unit) => unit.name)],
        },
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
}

// Each Unit's questions for a wave stage, answered in the chat before the wave
// hands it to a builder: the evidence the engine's hold reads when the summary
// guard is off (the runner's fixture profile).
export function seedAnsweredUnitQuestions(proj: string, stage: string, units: readonly string[]): void {
  for (const unit of units) {
    const dir = join(seededRecordDir(proj), "construction", unit, stage);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${stage}-questions.md`), "# Questions\n\n## Q1. Who can see a saved item?\n\n[Answer]: Its owner\n", "utf-8");
  }
}

/** Seed a Bolt DAG whose topological batches are already known. */
export function seedBoltDagBatches(proj: string, batches: string[][]): void {
  seedBoltDag(proj, batches.flat(), batches);
}

/**
 * Seed a SEED-style workspace shell plus ONE default intent record + cursors +
 * registry, so the path helpers resolve the per-intent record. The record dir
 * holds no aidlc-state.md until a seeder writes one (a bare createTestProject
 * leaves an empty record).
 */
export function seedWorkspaceShell(proj: string, space = DEFAULT_SPACE): void {
  const intentsDir = intentsDirOf(proj, space);
  mkdirSync(join(proj, "aidlc", "spaces", space, "memory"), { recursive: true });
  mkdirSync(seededRecordDir(proj, space), { recursive: true });
  // Pin the per-clone audit-shard token so a spawned tool's shard is
  // deterministic (see FIXTURE_CLONE_ID / seededAuditShard).
  // The engine folder as the engine makes it: its .gitignore first.
  for (const sub of ["sessions", "units"]) mkdirSync(join(proj, "aidlc", ".aidlc-engine", sub), { recursive: true });
  writeFileSync(join(proj, "aidlc", ".aidlc-engine", ".gitignore"), "*\n", "utf-8");
  writeFileSync(join(proj, "aidlc", ".aidlc-engine", "clone-id"), `${FIXTURE_CLONE_ID}\n`, "utf-8");
  // A fixture has no git, so its first gate would say the no-git line: this
  // project has already heard it (t-no-git-said-once removes the record).
  mkdirSync(join(proj, "aidlc", ".aidlc-engine", "sessions"), { recursive: true });
  writeFileSync(join(proj, "aidlc", ".aidlc-engine", "sessions", "no-git-said"), "2026-01-01T00:00:00Z\n", "utf-8");
  // The cursors (per-user, gitignored on a real project) + the canonical registry.
  writeFileSync(join(proj, "aidlc", "active-space"), `${space}\n`, "utf-8");
  writeFileSync(join(intentsDir, "active-intent"), `${DEFAULT_RECORD_DIR}\n`, "utf-8");
  writeFileSync(
    join(intentsDir, "intents.json"),
    `${JSON.stringify(
      [
        {
          uuid: DEFAULT_INTENT_UUID,
          slug: DEFAULT_RECORD_DIR.replace(/-[0-9a-f]+$/, ""),
          dirName: DEFAULT_RECORD_DIR,
          status: "in-flight",
        },
      ],
      null,
      2,
    )}\n`,
    "utf-8",
  );
}

/**
 * Remove the seeded workspace record + cursor so the no-workspace (no active
 * intent) path is tested. Leaves the shell (active-space + spaces/default/) so a
 * resolver still finds the space; the record dir + cursor + registry go.
 */
export function removeWorkspaceRecord(proj: string, space = DEFAULT_SPACE): void {
  const intentsDir = intentsDirOf(proj, space);
  rmSync(intentsDir, { recursive: true, force: true });
}

/**
 * On Windows, rewrite a POSIX-ish temp path to a mixed-mode Windows path via
 * `cygpath -m`. No-op on platforms without cygpath.
 */
export function toPortablePath(p: string): string {
  if (process.platform !== "win32") return p;
  try {
    return execFileSync("cygpath", ["-m", p], { encoding: "utf8", timeout: NATIVE_STARTUP_TIMEOUT_MS }).trim() || p;
  } catch {
    return p;
  }
}

/**
 * Copy a state fixture into the default intent's record:
 * <proj>/aidlc/spaces/default/intents/<record>/aidlc-state.md. `fixturePath` may
 * be an absolute path or a bare fixture filename resolved against FIXTURES_DIR.
 */
export function seedStateFile(proj: string, fixturePath: string): void {
  const recDir = seededRecordDir(proj);
  mkdirSync(recDir, { recursive: true });
  const src = existsSync(fixturePath) ? fixturePath : join(FIXTURES_DIR, fixturePath);
  copyFileSync(src, join(recDir, "aidlc-state.md"));
}

/**
 * Copy the audit sample into the default intent's DETERMINISTIC per-clone shard
 * (<record>/audit/<host>-<FIXTURE_CLONE_ID>.md) — the SAME shard a spawned tool
 * resolves (the fixture pins the clone-id). Seeding the tool's own shard means
 * the seeded trail and the tool's appends share one file: readers glob audit/*.md
 * and merge by timestamp, and a test that sabotages the shard blocks the tool.
 */
export function seedAuditFile(proj: string): void {
  const shard = seededAuditShard(proj);
  mkdirSync(dirname(shard), { recursive: true });
  copyFileSync(join(FIXTURES_DIR, "audit-sample.md"), shard);
}

/**
 * Record an artifact write the way a harness does: through the shipped
 * write-audit hook, which emits ARTIFACT_CREATED/ARTIFACT_UPDATED and stamps
 * the row with the scope's active Summary Authorization Id. Tests that seed
 * writes must use this rather than appending ARTIFACT_* rows by hand, because
 * completion decides by descent from that stamp, not by row order. `tool` is
 * the harness tool name the hook classifies (Edit always records an update).
 */
export function recordArtifactWriteViaHook(
  proj: string,
  file: string,
  tool: "Write" | "Edit" = "Write",
  extraEnv: NodeJS.ProcessEnv = {},
): void {
  // The hook never creates the audit trail (the orchestrator does at workflow
  // start); a fixture that has not seeded one gets the header the emitter
  // would have written, so the row lands instead of being dropped silently.
  const shard = seededAuditShard(proj);
  if (!existsSync(shard)) {
    mkdirSync(dirname(shard), { recursive: true });
    writeFileSync(shard, "# AI-DLC Audit Log\n", "utf-8");
  }
  const rowsBefore = readFileSync(shard, "utf-8").split("**Event**: ARTIFACT_").length;
  const result = spawnSync(
    process.execPath,
    [join(AIDLC_SRC, "hooks", "aidlc-write-audit-log.ts")],
    {
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, ...extraEnv },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "fixture audit hook" }),
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: tool,
        tool_input: { file_path: file },
      }),
      encoding: "utf-8",
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `write-audit hook failed for ${file}: ${result.stdout}${result.stderr}`,
    );
  }
  const rowsAfter = readFileSync(shard, "utf-8").split("**Event**: ARTIFACT_").length;
  if (rowsAfter !== rowsBefore + 1) {
    throw new Error(
      `write-audit hook recorded no ARTIFACT row for ${file} (is it under the active record?)`,
    );
  }
}

/**
 * The `## ` section lines a worker brief carries, as `aidlc-testing-posture.ts brief`
 * prints them (fence on): the plan-approval guard's handoff check wants one line of
 * each family, so a fixture that hands the developer the marker lines by hand
 * appends these. The real brief is dispatched in t265, which catches drift.
 */
export const WORKER_BRIEF_SECTIONS_FIXTURE =
  "\n## Files and commands\n\n## The plan file\n\n## Approved plan\n\n## Approved unit-test instructions\n";

/**
 * Recursively remove a temp project dir; guards against empty/non-existent paths.
 */
export function cleanupTestProject(proj: string | undefined): void {
  if (proj && existsSync(proj)) removeTreeWithRetry(proj);
}

/** What a refusal says for a project in a synced folder (syncFolderClause), whatever the service. */
export const SYNC_FOLDER_WORDS = "folder; sync can change files AI-DLC checks. Move it out of the synced folder or pause sync for it.";

/**
 * The environment that puts `project` in a synced folder for a child process:
 * on Windows its OneDrive folder; elsewhere a Dropbox root named in the
 * .dropbox/info.json of `home`, a scratch folder the caller cleans up.
 */
export function syncedFolderEnv(project: string, home: string): Record<string, string> {
  if (process.platform === "win32") return { OneDrive: project };
  mkdirSync(join(home, ".dropbox"), { recursive: true });
  writeFileSync(join(home, ".dropbox", "info.json"), JSON.stringify({ personal: { path: project } }));
  return { HOME: home };
}

/**
 * Portable in-place text replace. `pattern` may be a string (replaced once) or a
 * RegExp (use the `g` flag for replace-all).
 */
export function sedReplaceInFile(
  file: string,
  pattern: string | RegExp,
  replacement: string,
): void {
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(pattern, replacement));
}

// ============================================================================
// Worktree fixtures.
//
// aidlc-worktree.ts runs REAL `git worktree add/remove/list` and asserts it is
// invoked from the main checkout (assertNotSiblingWorktree, aidlc-worktree.ts).
// So a worktree-tier test needs an actual git repo on `main` with one
// commit, plus the per-intent workspace shell for the audit emit. These helpers
// build and tear that down.
// ============================================================================

/** Basename prefix every worktree fixture lives under; cleanup refuses any
 *  path whose basename doesn't start with it (defence-in-depth). */
export const WORKTREE_FIXTURE_PREFIX = "aidlc-worktree-";

/**
 * Create a fresh git repo in a tempdir with one commit on `main`, plus the
 * per-intent workspace shell. Returns the canonical (realpath) project path — git
 * worktree list --porcelain emits canonical paths, so callers comparing to
 * this path need the canonical form too (macOS /var -> /private/var). Runs
 * init + symbolic-ref main (not `git init -b`, which needs git >= 2.28) + a
 * seed commit. Throws on any git failure rather than returning a bad path.
 */
export function setupWorktreeFixture(): string {
  const base = process.env.TMPDIR || tmpdir();
  let proj = mkdtempSync(join(base, WORKTREE_FIXTURE_PREFIX));
  // Canonicalise so `git worktree list --porcelain` paths compare equal.
  try {
    proj = realpathSync(proj);
  } catch {
    /* keep the raw path */
  }
  proj = toPortablePath(proj);
  const git = (args: string[]): void => {
    const r = spawnSync("git", args, { cwd: proj, encoding: "utf8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "fixture git" }) });
    if (r.status !== 0) {
      rmSync(proj, { recursive: true, force: true });
      throw new Error(
        `git ${args.join(" ")} failed: ${r.stderr?.trim() || r.stdout?.trim() || `exit ${r.status}`}`,
      );
    }
  };
  git(["init", "-q"]);
  git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(["config", "user.email", "t@x"]);
  git(["config", "user.name", "t"]);
  writeFileSync(join(proj, "README.md"), "seed\n");
  git(["add", "README.md"]);
  git(["commit", "-qm", "init"]);
  // Seed the per-intent workspace shell + default record so the data-path
  // helpers (and the worktree-mirror resolution that threads relativeRecordDir)
  // anchor under aidlc/spaces/default/intents/<record>/ instead of a flat
  // aidlc-docs/ tree.
  seedWorkspaceShell(proj);
  // Bolt creation requires a selected registry intent; cursors ignore stateless records.
  writeFileSync(seededStateFile(proj), "# AI-DLC State\n", "utf-8");
  return proj;
}

/**
 * Remove a worktree fixture: remove every child worktree (errors swallowed so a
 * partially-set-up fixture still cleans), then rm -rf the parent. Refuses any
 * path whose basename doesn't start with the fixture prefix.
 */
export function cleanupWorktreeFixture(proj: string | undefined): void {
  if (!proj?.trim()) return;
  if (!basename(proj).startsWith(WORKTREE_FIXTURE_PREFIX)) return;
  if (!existsSync(proj)) return;
  // Prune any registered child worktrees first so rm -rf doesn't orphan git
  // metadata. `git worktree list --porcelain` lists the main checkout first.
  const list = spawnSync("git", ["-C", proj, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
    timeout: remainingCleanupTimeoutMs(NATIVE_PROCESS_CLEANUP_TIMEOUT_MS),
  });
  if (list.status === 0) {
    let mainSeen = false;
    for (const line of (list.stdout || "").split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const wt = line.slice("worktree ".length);
      if (!mainSeen) {
        mainSeen = true;
        continue;
      }
      spawnSync("git", ["-C", proj, "worktree", "remove", "--force", wt], {
        encoding: "utf8",
        timeout: remainingCleanupTimeoutMs(NATIVE_PROCESS_CLEANUP_TIMEOUT_MS),
      });
    }
  }
  removeTreeWithRetry(proj);
}

function removeTreeWithRetry(path: string): void {
  const deadline = Date.now() + remainingCleanupTimeoutMs(NATIVE_PROCESS_CLEANUP_TIMEOUT_MS);
  let lastErr: unknown;
  for (let i = 0; ; i++) {
    try {
      rmSync(path, { recursive: true, force: true });
      if (existsSync(path)) {
        throw Object.assign(new Error(`fixture directory still exists after removal: ${path}`), { code: "ENOTEMPTY" });
      }
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableRmError(err) || Date.now() >= deadline) break;
      sleepSync(Math.min(50 * (i + 1), 500, Math.max(0, deadline - Date.now())));
    }
  }
  throw lastErr;
}

function isRetryableRmError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && RETRYABLE_RM_CODES.has(code);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface IntegrationProjectOptions {
  /** Seed aidlc-state.md from this fixture (path or FIXTURES_DIR-relative name). */
  withState?: string;
  /** Seed the audit shard from audit-sample.md. */
  withAudit?: boolean;
  /** Remove the scaffolded intent record + cursor (test the no-workspace path). */
  noAidlcDocs?: boolean;
  /** Strip AWS_AIDLC_DEFAULT_SCOPE from the copied settings.json so shell env wins. */
  stripEnvScope?: boolean;
  /** Drop in the greenfield-todo stub project. */
  withGreenfieldStub?: boolean;
  /** Drop in the brownfield-todo stub project. */
  withBrownfieldStub?: boolean;
  /** Copy the reverse-engineering deliverables into the space-level per-repo
   *  codekb store (`aidlc/spaces/<space>/codekb/<repo>/`), where the stage
   *  writes them — not into the intent record. */
  withReArtifacts?: boolean;
  /** Copy the requirements/design/units inception artifact set. */
  withInceptionArtifacts?: boolean;
  /** Copy the construction functional-design artifact. */
  withConstructionArtifacts?: boolean;
  /**
   * Seed the Harness-Engineer custom harness (custom scope + two chained stages
   * + sensor + project rule) into the copied .claude/ and recompile the stage
   * graph. The two-driver prerequisite - see
   * tests/harness/custom-harness.ts.
   */
  customHarness?: boolean;
}

/**
 * Scaffold a full integration project: a temp dir with the shipped
 * dist/claude/.claude/ copied into <proj>/.claude, plus any requested
 * fixtures.
 *
 * Hooks/tools are .ts run via bun and need no executable bit.
 *
 * Returns the (portable) project path.
 */
export function setupIntegrationProject(
  opts: IntegrationProjectOptions = {},
): string {
  const proj = createTestProject();
  cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
  // Copy the method tree (aidlc/spaces/default/memory/) to the project
  // root beside .claude/ - the resolver reads the rule layers from there.
  seedAidlcMemory(proj);

  if (opts.withState) seedStateFile(proj, opts.withState);
  if (opts.withAudit) seedAuditFile(proj);

  if (opts.noAidlcDocs) {
    removeWorkspaceRecord(proj);
  }

  if (opts.stripEnvScope) {
    const settings = join(proj, ".claude", "settings.json");
    if (existsSync(settings)) {
      const kept = readFileSync(settings, "utf8")
        .split("\n")
        .filter((l) => !l.includes('"AWS_AIDLC_DEFAULT_SCOPE":'))
        .join("\n");
      writeFileSync(settings, kept);
    }
  }

  if (opts.withGreenfieldStub) {
    cpSync(join(FIXTURES_DIR, "greenfield-todo"), proj, { recursive: true });
  }
  if (opts.withBrownfieldStub) {
    cpSync(join(FIXTURES_DIR, "brownfield-todo"), proj, { recursive: true });
  }

  if (opts.withReArtifacts) {
    const dest = seededCodekbDir(proj);
    mkdirSync(dest, { recursive: true });
    cpSync(join(FIXTURES_DIR, "re-artifacts"), dest, { recursive: true });
  }

  if (opts.withInceptionArtifacts) {
    const ra = join(seededRecordDir(proj), "inception", "requirements-analysis");
    const ad = join(seededRecordDir(proj), "inception", "domain-design");
    const ug = join(seededRecordDir(proj), "inception", "units-generation");
    mkdirSync(ra, { recursive: true });
    mkdirSync(ad, { recursive: true });
    mkdirSync(ug, { recursive: true });
    const ia = join(FIXTURES_DIR, "inception-artifacts");
    copyFileSync(join(ia, "requirements.md"), join(ra, "requirements.md"));
    // domain-design collapses to a single consolidated `components.md` catalogue.
    copyFileSync(join(ia, "components.md"), join(ad, "components.md"));
    for (const f of ["unit-of-work.md", "unit-of-work-story-map.md"]) {
      copyFileSync(join(ia, f), join(ug, f));
    }
  }

  if (opts.withConstructionArtifacts) {
    const dest = join(
      seededRecordDir(proj),
      "construction",
      "todo-core",
      "functional-design",
    );
    mkdirSync(dest, { recursive: true });
    copyFileSync(
      join(FIXTURES_DIR, "construction-artifacts", "functional-design.md"),
      join(dest, "functional-design.md"),
    );
  }

  // customHarness is seeded LAST so it edits + recompiles against the final
  // .claude/ (after every other stub has landed). Mutates scope metadata,
  // stage-graph.json, the stages tree, sensors/, and the workspace memory, then
  // recompiles.
  if (opts.customHarness) seedCustomHarness(proj);

  return proj;
}

// ============================================================================
// Workspace-journey fixture.
//
// The live multi-repo / intent / space journey needs a workspace whose shape the
// per-intent fixtures above never model: TWO sibling code repos under one
// workspace root, the shipped harness shell, and NO pre-created intent (the
// journey's step 1 auto-creates it live). setupWorkspaceJourney() builds that.
//
// Why a fresh tmpdir root (not createTestProject's reuse): the journey's
// construction beat forks git worktrees INSIDE the sibling repos, and
// assertNotSiblingWorktree (aidlc-worktree.ts) is a STRUCTURAL git check
// (`git rev-parse --show-toplevel` vs `dirname(--git-common-dir)`) keyed on the
// target repo's cwd. Scaffolding under .claude/worktrees/ would leave the
// spawned tool inside this very worktree's git tree; an os.tmpdir() root with
// its own git-init'd sibling repos makes toplevel == dirname(common-dir) hold
// for each repo, so the guard passes (the same posture setupCodexProject takes).
//
// Harness-parameterized so every shipped distribution can reuse ONE fixture:
// the matrix resolves any discovered harness's dist root, so live drivers and
// deterministic fixture tests alike pick their row without touching this file.
// ============================================================================

export type JourneyHarness = ShippedHarnessName;

export interface WorkspaceJourney {
  /** The tmp workspace root (canonical realpath) — the project dir every driver
   *  points the engine at (--project-dir / spawn cwd). The aidlc/ roof + the
   *  harness engine dir live directly under here; the sibling repos are children. */
  root: string;
  /** Sibling repo dirs (immediate children of root), git-init'd with one commit
   *  so discoverSiblingRepos(root) returns ["repo-a","repo-b"]. */
  repoA: string;
  repoB: string;
  /** An isolated $HOME the codex harness needs for its CODEX_HOME/config.toml.
   *  Allocated for every harness so callers can rely on it; only codex uses it. */
  home: string;
  /** The harness this shell was seeded for. */
  harness: JourneyHarness;
}

function gitInit(dir: string, seedFile: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, seedFile), "seed\n", "utf-8");
  for (const args of [
    ["init", "-q"],
    ["symbolic-ref", "HEAD", "refs/heads/main"],
    ["add", "-A"],
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"],
  ]) {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf-8", timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS, { phase: "fixture git" }) });
    if (r.status !== 0) {
      throw new Error(`git ${args.join(" ")} in ${dir} failed: ${r.stderr?.trim() || r.stdout?.trim()}`);
    }
  }
}

/**
 * Scaffold a multi-repo workspace journey root and return its paths. Copies the
 * shipped dist/<harness>/ shell (engine dir + the sibling aidlc/ memory shell)
 * into a fresh os.tmpdir() root, then git-init's two sibling repos (repo-a,
 * repo-b) as immediate children so discoverSiblingRepos finds them sorted. Does
 * NOT auto-create an intent - the journey's step 1 does that live; the shell ships
 * the default space's memory only.
 *
 * Each repo gets a tiny brownfield-ish source file + an initial commit so a
 * reverse-engineering stage has something to scan and write per-repo codekb for
 * (the journey's step-2 cheaper variant), and so the construction-worktree guard
 * sees a real checkout.
 */
export function setupWorkspaceJourney(harness: JourneyHarness = "claude"): WorkspaceJourney {
  const root = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-journey-")));
  const home = join(root, ".home");
  mkdirSync(home, { recursive: true });

  // 1. Copy the complete shipped distribution root. The matrix resolves the
  //    manifest-backed dist row; copying its entries keeps this fixture agnostic
  //    to engine-dir, root-file, and emitted-skill layout differences.
  //    Loaded lazily, NOT at module scope: harness-matrix.ts walks harness/ and
  //    dist/ at import time, and fixtures.ts is imported by sandbox tests (t52's
  //    t48 sandbox) whose trees ship neither - a top-level import throws ENOENT
  //    there. Same posture as resetSelectionSensitiveCaches above.
  const { harnessByName } = requireHere(
    "./harness-matrix.ts",
  ) as typeof import("./harness-matrix.ts");
  const distRoot = harnessByName(harness).distRoot;
  for (const entry of readdirSync(distRoot)) {
    cpSync(join(distRoot, entry), join(root, entry), { recursive: true });
  }

  // Pin the per-clone audit-shard token (gitignored on a real project) so any
  // shard a spawned tool writes is deterministic — same posture as the per-intent
  // fixtures (FIXTURE_CLONE_ID / seededAuditShard).
  for (const sub of ["sessions", "units"]) mkdirSync(join(root, "aidlc", ".aidlc-engine", sub), { recursive: true });
  writeFileSync(join(root, "aidlc", ".aidlc-engine", ".gitignore"), "*\n", "utf-8");
  writeFileSync(join(root, "aidlc", ".aidlc-engine", "clone-id"), `${FIXTURE_CLONE_ID}\n`, "utf-8");

  // 2. Two git-init'd sibling repos as immediate children of the root, each with a
  //    tiny source file so a reverse-engineering scan has real content and the
  //    construction guard sees a checkout. discoverSiblingRepos sorts + dedups, so
  //    the names come back ["repo-a","repo-b"] regardless of creation order.
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  gitInit(repoA, "main.py");
  gitInit(repoB, "main.py");

  return { root, repoA, repoB, home, harness };
}

/** Remove a workspace-journey root. Mirrors the codex test's rmSync(root) and
 *  cleanupTuiProject's AIDLC_KEEP_TEMP escape hatch (a timed-out live journey
 *  otherwise leaves nothing under a random mkdtemp name to inspect). */
export function cleanupWorkspaceJourney(journey: WorkspaceJourney | undefined): void {
  if (!journey?.root) return;
  if (process.env.AIDLC_KEEP_TEMP === "1") {
    process.stderr.write(`[fixtures] AIDLC_KEEP_TEMP=1 — preserved ${journey.root}\n`);
    return;
  }
  if (existsSync(journey.root)) removeTreeWithRetry(journey.root);
}

/**
 * A state file without the time of its Last Updated line, to compare one piece
 * of work across a turn that must leave it alone. The agent's plan or task step
 * that names the stage the selected work is on writes that time again
 * (aidlc-sync-workflow-state.ts) and changes nothing else, and it can do so
 * before the turn moves on to other work. Only a time is hidden, and only in the
 * first such line: a missing, emptied or second line still differs.
 */
export function withoutLastUpdated(state: string): string {
  return state.replace(/^(- \*\*Last Updated\*\*: )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/m, "$1<time>");
}

/**
 * The plan question for a request typed with no plan named: the agent's two
 * engine calls, as the orchestrator skill has it run them. `next <words>`
 * returns the plan proposal step (a print for the agent naming every plan),
 * the agent proposes `plan` with `next --propose <plan> --request <id>`, and
 * the engine renders the question (`scope-confirm`, or the `compose-offer` for
 * `plan === "compose"`). Where work is here but none is selected, the first
 * call returns the none-selected reading print instead, whose "new work"
 * reading is `next --request <id> --propose <plan>`; that is followed the same
 * way. A first call that is already a question (or any other step) is returned
 * as it is.
 */
export function planOffer(
  tool: string,
  proj: string,
  words: string[],
  plan: string = proposePlanLikeTheAgent(words.join(" ")),
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): OrchestrateTestResult {
  return followProposal(runOrchestrateNext(tool, proj, words, options), tool, proj, options, plan);
}

/**
 * The agent's step after the plan proposal print, for a test: `next --propose
 * <plan> --request <id>`, with the plan a test names or the stand-in below
 * reads from the request. Any other result (a question, a reading print of
 * another shape, an error) is returned as it came, so a test that is about
 * the print itself sees it.
 */
export function followProposal(
  first: OrchestrateTestResult,
  tool: string,
  proj: string,
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
  plan?: string,
): OrchestrateTestResult {
  const argv = proposalFollowUp(first.directive, plan);
  return argv === null ? first : runOrchestrateNext(tool, proj, argv, options);
}

/**
 * The `next` arguments the agent's proposal step runs after the plan proposal
 * print (`--propose <plan> --request <id>`), or null when `directive` is not
 * that print. For a test helper that spawns the engine its own way.
 */
export function proposalFollowUp(directive: unknown, plan?: string): string[] | null {
  const d = directive as { kind?: unknown; message?: unknown } | null | undefined;
  const message = d?.kind === "print" ? String(d.message ?? "") : "";
  if (!message.includes("--propose <plan> --request")) return null;
  const id = /--request ([0-9a-f]{8})/.exec(message)?.[1];
  if (id === undefined) return null;
  // Beside finished work the print opens "The person said:" instead.
  const request = /^The person (?:asked for new work|said): "([^"]*)"/.exec(message)?.[1] ?? "";
  return ["--propose", plan ?? proposePlanLikeTheAgent(request), "--request", id];
}

/**
 * A stand-in for the agent's reading of a request, for tests only: the engine
 * hands every plan to the agent and never reads the words itself (the plan
 * proposal step, t-plan-proposed-by-the-agent), and a test cannot run a model,
 * so this names the plan a reasonable agent proposes for the requests the
 * tests type. Each test may name the plan it wants instead.
 */
export function proposePlanLikeTheAgent(request: string): string {
  const words = request.toLowerCase();
  const says = (...needles: string[]): boolean => needles.some((needle) => new RegExp(`\\b${needle}\\b`).test(words));
  if (says("refactor", "clean up", "simplify")) return "refactor";
  if (says("cve", "vulnerability", "security")) return "security-patch";
  if (says("proof of concept", "prototype", "poc", "spike")) return "poc";
  if (says("mvp", "minimum viable")) return "mvp";
  if (says("workshop", "lab", "training")) return "workshop";
  if (says("infrastructure", "infra", "deploy", "deployment")) return "infra";
  if (says("express", "lightweight")) return "express";
  if (says("fix", "bug", "broken", "crash", "bugfix")) return "bugfix";
  return "compose";
}
