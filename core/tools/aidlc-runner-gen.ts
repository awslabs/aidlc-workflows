// The runner-skill generator — one tool, two runner families.
//
// (1) STAGE-RUNNERS: one thin `skills/aidlc-<stage>/SKILL.md`
//     per RUNNABLE compiled stage slug. A stage-runner is OPT-IN SUGAR: it
//     packages `/aidlc --stage <slug> --single`, which works without it, into a
//     typeable `/aidlc-<stage>` command. The authoritative authoring path is
//     "write a stage file"; this generator bakes a runner shell over the
//     compiled graph so the set of runners can never drift from the set of
//     stages by hand. The bootstrap INITIALIZATION stages are excluded (they
//     have no standalone --single meaning); the whole init phase is packaged as
//     ONE `/aidlc-init` runner over intent creation instead.
//     Plugin-owned stages use their bare plugin-prefixed slug as the runner
//     name; core stages keep the `aidlc-<stage>` name.
//
// (2) SCOPE-RUNNERS: one thin runner per shipped scope file whose frontmatter
//     declares `runner: true`. A scope-runner is packaging, not definition:
//     each is a shell that drives the engine (`aidlc-orchestrate next --scope
//     <scope>`, `next --entry --scope <scope>` on Claude Code, whose first
//     command carries none of the person's words) to `done` with a fixed scope
//     and no scope detection. The full
//     set of scopes is always reachable via `/aidlc --scope <name>`; runners
//     are typeable sugar over the high-traffic ones marked in scope metadata.
//
// COMPOSE, don't reimplement. The stage-slug list comes from loadGraph() — the
// one compiled source of truth (data/stage-graph.json); the scope list comes
// from the harness's shipped `scopes/*.md` files. A stage added to the graph
// (or a scope file dropped in) flows into a runner with no edit here, and the
// drift guards (`check` for stages - t129; `scopes --check` for scopes - t130)
// fail CI if the stage set or the selected scope-runners' contents diverge
// from their sources.
//
// NO HOOKS in any runner: the spine hooks are wired by the harness install,
// so a runner carries no `hooks:` block to replicate or drift-guard - the
// deterministic spine is inherited, not copied.
//
// The conductor persona is delivered by the ENGINE on the first `next` - baked
// into the run-stage directive, or the first rules part sent ahead of it - so
// the runner body does NOT load conductor.md by hand.
//
// Subcommands:
//   write            — (re)generate every STAGE-runner dir from the compiled
//                      stage list, plus the init and compose shortcuts.
//   check            — STAGE-runner drift guard: exit 0 iff the on-disk runner
//                      set == the compiled stage-slug set (no missing, no
//                      orphan); exit 1 with a diff on stdout otherwise.
//   list             — print the stage slugs one per line (debugging aid).
//   scopes [--all] [--check] [--out <skills-dir>]
//                    — generate/validate SCOPE-runner skills over
//                      the harness's `scopes/*.md` (`runner: true`, or `--all`).
//
// Env seams (mirror aidlc-lib.ts): AIDLC_SCOPES_DIR points the scope-file reader
// at an isolated tree; --out points the scope writer at an isolated skills dir.

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  errorMessage,
  frontmatterBlock,
  hasRunnerGenMarker,
  isPluginEnabled,
  isScopeName,
  loadScopeMetadataAll,
  loadStageGraphAll,
  pluginsEnabled,
  runnerFrontmatterAdditions,
  scopeGridPath,
  SCOPE_NAME_RULE,
} from "./aidlc-lib.ts";
import { type GraphStage, loadGraph } from "./aidlc-graph.ts";
import {
  aidlcDispatcherInvocation,
  aidlcToolInvocation,
  treeEntrySkillInvocation,
  runtimeHarnessDir as harnessDir,
  refuseLinkOnTheWay,
  resolveHarnessPath,
  resolveSkillsPath,
  runtimeHarnessName,
  runtimeProjectDir,
} from "./aidlc-runtime-paths.ts";

// On Claude Code a shortcut's first command is `next --entry` with the
// shortcut's own arguments after it, and the engine reads the person's typed
// line from its own record (shortcutEntryWords); every other tree's shortcut
// forwards `$ARGUMENTS`.
function entryFirstCommand(): boolean {
  return runtimeHarnessName() === "claude";
}

// =========================================================================
// STAGE-RUNNER HALF
// =========================================================================

// The dir name for a stage's runner skill. Core stages keep `aidlc-<slug>`;
// plugin-owned stages use the bare plugin-prefixed slug. The skill `name`
// frontmatter equals the dir name (Agent-Skills-spec invariant t123 asserts).
function runnerDirName(node: Pick<GraphStage, "slug" | "plugin">): string {
  return node.plugin ? node.slug : `aidlc-${node.slug}`;
}

// Initialization-phase stages are bootstrap: they have no standalone meaning
// (`produces: []`, and the engine's --single mode REFUSES them — you cannot
// scaffold half a workspace). The whole initialization phase is run as ONE
// atomic operation by `intent-create` (aidlc-utility.ts: mint intent + detect
// the workspace + state-init in one call). So a per-init-stage `--single`
// runner would be a typeable command that always errors. We exclude them from
// stage-runner generation and ship ONE `/aidlc-init` runner that starts intent
// creation instead - initialization is a PHASE, not standalone stages, so the
// stage-runner set is the runnable (non-init) stages. A stage whose
// frontmatter says `runner: false` (one that only makes sense inside its
// scope's workflow) is left out the same way, so the drift guard reads it as
// having no runner rather than missing one, and write prunes a runner
// generated for it earlier.
function isRunnableStage(node: GraphStage): boolean {
  return node.phase !== "initialization" && node.runner !== false;
}

// The runnable stage nodes — every compiled stage EXCEPT the bootstrap
// initialization stages and those that opt out with `runner: false`. This is
// the source of truth for which stage-runners exist; a runner is generated for
// each, and the drift guard asserts the on-disk set matches it exactly.
export function runnableStages(): GraphStage[] {
  return loadGraph().filter(isRunnableStage);
}

// The runnable stage-slug list (graph/topological-author order), excluding the
// bootstrap initialization stages.
function stageSlugs(): string[] {
  return runnableStages().map((s) => s.slug);
}

// The dir name for the init-phase runner: `/aidlc-init`. It wraps the whole
// initialization phase via intent creation, NOT a single stage.
const INIT_RUNNER_DIR = "aidlc-init";

function nativeRunnerFrontmatter(): string {
  const lines = runnerFrontmatterAdditions();
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

// Render the runner shell for one stage. The body is intentionally thin:
// it states what the runner does and the one command it drives. It does NOT
// load the conductor persona (the engine bakes it into the first `next`), and it
// carries NO `hooks:` block (the spine is wired by the harness install).
//
// `name` == dir (spec invariant). `description` is present and non-empty (spec
// invariant). The `--single` invariant is named in prose so a reader of the
// runner understands it never advances the main workflow.
export function renderStageRunner(node: GraphStage): string {
  const dir = runnerDirName(node);
  const entrySkill = treeEntrySkillInvocation();
  const descriptionLead = node.plugin
    ? `Run the ${node.plugin} plugin \`${node.slug}\` stage (${node.phase} phase) in isolation, without`
    : `Run the AI-DLC \`${node.slug}\` stage (${node.phase} phase) in isolation, without`;
  const bodyLead = node.plugin
    ? `Run the \`${node.slug}\` stage from the ${node.plugin} plugin on its own. This is opt-in packaging over`
    : `Run the \`${node.slug}\` stage on its own. This is opt-in packaging over`;
  return `---
name: ${dir}
generated-by: aidlc-runner-gen
description: >
  ${descriptionLead}
  advancing the main workflow. Packages \`${entrySkill} --stage ${node.slug} --single\`:
  the engine emits one run-stage directive for ${node.slug} and its gate, the
  conductor runs it, then the single-stage run commits a synthetic-id pair and
  stops. The main workflow's Current Stage is never touched.
argument-hint: ""
user-invocable: true
${nativeRunnerFrontmatter()}\
---

# AI-DLC Stage Runner - ${node.slug}

${bodyLead}
\`${entrySkill} --stage ${node.slug} --single\`; the same stage is always reachable via
that flag without this skill.

## Steps

1. Ask the engine for the single-stage directive:

   \`\`\`bash
   ${aidlcToolInvocation("orchestrate")} next --stage ${node.slug} --single
   \`\`\`

   The engine emits one \`run-stage\` directive for \`${node.slug}\` (carrying the
   lead agent and its persona, the resolved consumes/produces paths, the rules
   and sensors in context, and the conductor persona on the workflow's first
   run-stage). When the
   stage's rules do not fit beside it (most stages on GitHub Copilot, and any
   stage whose memory files have grown large), \`load-steering\` parts come
   first instead. For each part, apply \`directive.rules_content\` in array
   order and keep it as this stage's rules, and adopt \`conductor_persona\` when
   the part carries it. Then run
   \`${aidlcToolInvocation("orchestrate")} continue <directive.receipt>\` (the
   receipt is the 8-character string printed at the top of the directive; copy
   it, never rebuild it) and act on the directive that comes back. Do not call
   \`report\` for a part or tell the user about it. Repeat until the
   \`run-stage\` arrives, show its \`stage_validity\` and \`change_notices\`
   once, and run the stage exactly as it describes; do not load the conductor
   persona by hand, the engine delivers it.

2. Before acting on the directive, read
   \`${harnessDir()}/aidlc-common/protocols/stage-protocol.md\`. Then read every
   \`${harnessDir()}/aidlc-common/protocols/stage-protocol-<module>.md\` named by
   \`directive.protocol_modules\`. Load every listed module before reading the
   stage body or running its topology; skip only a module already loaded earlier
   in this session.

3. When the stage's work is done, commit the single-stage record:

   \`\`\`bash
   ${aidlcToolInvocation("orchestrate")} report --single --stage ${node.slug} --result completed
   \`\`\`

   This records a STAGE_STARTED / STAGE_COMPLETED pair under a synthetic workflow
   id and stops. It NEVER writes the main workflow's \`Current Stage\` - a
   single-stage run is isolated by design (the tool refuses to advance the main
   workflow).
`;
}

// Render the `/aidlc-init` runner: a thin wrapper over the deterministic
// `intent-create` move (which runs the whole initialization phase — mint the
// intent + detect the workspace + build state — in one call). This is the
// init-phase analogue of the per-stage runners: opt-in packaging over a path
// the engine already names at creation. With a named scope and a description
// it drives `intent-create`; a description without a scope goes to
// `next --new-intent`, so the person sees the same plan offer `/aidlc` makes
// instead of a default scope they never saw.
// It never carries the `--stage <slug> --single` or `next [--entry] --scope <name>`
// body marker, so neither the stage-runner drift guard nor the scope-runner prune
// ever counts it. There is no user-facing `/aidlc --init`: the workspace shell
// ships in dist/ and the engine auto-creates the first intent - this runner
// just makes that explicit.
export function renderInitRunner(): string {
  const entrySkill = treeEntrySkillInvocation();
  const entry = entryFirstCommand();
  return `---
name: ${INIT_RUNNER_DIR}
generated-by: aidlc-runner-gen
description: >
  Start an AI-DLC workflow - run the whole Initialization phase (mint the
  intent, detect the workspace, build state) in one step, without typing a
  stage. The engine normally auto-creates the first intent; this is opt-in
  packaging over that move. Pass \`--scope <name>\` to seed the initial scope. A freeform description without a scope first gets the same plan offer as \`${entrySkill}\`, then continues as \`${entrySkill}\` does.
argument-hint: "[--scope <name>] [description]"
user-invocable: true
${nativeRunnerFrontmatter()}\
---

# AI-DLC - start a workflow (create the first intent)

Start a fresh AI-DLC workflow. The workspace shell ships in \`dist/\` (no setup
command), and the engine auto-creates the first intent when you describe what to
build - this skill is opt-in packaging over that creation move. Initialization is a
PHASE, not a single stage - it mints the intent, detects the workspace
(greenfield/brownfield), and builds \`aidlc-state.md\` together, in one
deterministic call. There is no per-init-stage runner because an init stage has
no standalone meaning.

## Steps

1. Read the user's \`$ARGUMENTS\`. The recognized flags are \`--scope <name>\`,
   \`--depth <level>\`, and \`--test-strategy <level>\`; the rest is a freeform
   description of what to build.

2. **The user named a scope** with \`--scope <name>\`: create the intent (run
   the initialization phase). Forward the recognized flags as-is, and pass any
   freeform description text via \`--arguments '<text>'\` (\`intent-create\` reads
   the description from the \`--arguments\` flag, NOT a positional: forwarding
   it bare would silently drop it). ALSO derive a short **\`--label\`**: a 2-3
   word kebab-case essence of what's being built (\`"I would like to build a
   simple calculator application"\` gives \`--label "simple calc"\`). The label
   becomes the readable, date-prefixed record dir name (\`<YYMMDD>-simple-calc\`);
   the full \`--arguments\` text is preserved separately in the audit + state:

   \`\`\`bash
   ${aidlcDispatcherInvocation("intent create")} --scope <scope> --arguments '<description>' --label '<2-3 word essence>'
   \`\`\`

   Print the tool's output and stop. This does not advance a stage; run
   \`${entrySkill}\` afterwards to continue. When only a scope was supplied, create
   nothing: run step 3's command${entry ? " (AI-DLC reads the scope from what they typed)" : ", which carries the scope,"} and act on what it
   returns as step 3 describes.

3. **The user described the work but gave no \`--scope\`** (even when the
   description starts with a scope name, as in \`feature flags for billing\`):
   do not create it on a scope they have not seen. ${entry
     ? "Run the engine's first command, which carries none of the person's words: AI-DLC reads what they typed after\n   this command from its own record as new work"
     : "Pass the arguments to the engine as new\n   work"}; it proposes the plan that fits the description (for example \`bugfix\`
   for a described bug) or offers to compose one, and asks the user to choose.
   Work already in progress is left as it is:

   \`\`\`bash
   ${aidlcToolInvocation("orchestrate")} next ${entry ? "--entry --new-intent" : "--new-intent $ARGUMENTS"}
   \`\`\`

   Before acting on each directive, read
   \`${harnessDir()}/aidlc-common/protocols/stage-protocol.md\` once per session,
   then every \`${harnessDir()}/aidlc-common/protocols/stage-protocol-<module>.md\`
   named by \`directive.protocol_modules\`. Act on the directive exactly as the
   \`aidlc\` skill's forwarding loop describes. From here the flow IS the
   \`${entrySkill}\` flow - continue its loop until the directive says stop.

4. If the user gave neither a scope nor a description, do not run a bare
   \`intent-create\`: ask what they want to build or which scope to use.
`;
}

// The dir name for the composer shortcut runner: `/aidlc-compose`. A thin
// typeable wrapper over `/aidlc compose ...` - the same one-door path, never a
// divergent flow.
const COMPOSE_RUNNER_DIR = "aidlc-compose";

// Render the `/aidlc-compose` runner: a thin wrapper over the engine's compose
// dispatch (`next compose ...`). Modeled on renderInitRunner's shape (its own
// hardcoded single-runner, NOT a reuse - renderInitRunner is init-specific).
// Drift-guard note: this runner drives `next compose`, so NEITHER existing
// guard counts it - the stage guard keys on the `--stage`+`--single` body
// marker and the scope guard byte-compares the frontmatter-selected scope set. Like
// `/aidlc-init`, its generation is covered by the packager's `--check`,
// which compares two fresh builds for determinism; it does not inspect an
// existing stale or hand-edited copy.
export function renderComposeRunner(): string {
  const entrySkill = treeEntrySkillInvocation();
  const entry = entryFirstCommand();
  return `---
name: ${COMPOSE_RUNNER_DIR}
generated-by: aidlc-runner-gen
description: >
  Compose a tailored AI-DLC workflow plan - the adaptive composer reads your
  task (or a scan report), proposes the EXECUTE/SKIP stage grid that fits,
  and after your approval authors it as a scope and runs it. A typeable
  shortcut for \`${entrySkill} compose\`; the same one door, forced to the full
  composer even when a stock scope would match.
argument-hint: "[description | --report <path> | --new-scope]"
user-invocable: true
${nativeRunnerFrontmatter()}\
---

# AI-DLC - compose a workflow plan

Force the adaptive composer on a task. This is packaging over
\`${entrySkill} compose ...\` - it does not add a second entry point; the engine
recognizes the compose request and names the composer dispatch, and the
conductor runs the same forwarding loop as \`${entrySkill}\`.

## Steps

${entry
    ? "1. Run the engine's first command, which carries none of the person's words: AI-DLC\n   reads what they typed after this command, `--report <path>` and `--new-scope`\n   included, from its own record:"
    : "1. Forward the user's `$ARGUMENTS` into the engine with the leading\n   `compose` verb (pass `--report <path>` / `--new-scope` through as-is):"}

   \`\`\`bash
   ${aidlcToolInvocation("orchestrate")} next ${entry ? "--entry compose" : "compose $ARGUMENTS"}
   \`\`\`

2. Act on the directive exactly as the \`aidlc\` skill's forwarding loop
   describes (the composer-dispatch print names the composer agent; render
   its proposal and hold the approve/edit/reject gate). From here the flow IS
   the \`${entrySkill}\` flow - continue its loop until the directive says stop.
`;
}

// Write (or refresh) every stage-runner dir from the RUNNABLE stage list (init
// stages excluded — see isRunnableStage), plus the single `/aidlc-init` phase
// wrapper and the `/aidlc-compose` composer shortcut. Idempotent: re-running
// emits byte-identical SKILL.md files. Also PRUNES any generated stage-runner
// dir whose slug is no longer a runnable compiled stage (old per-init runners,
// stages of a disabled plugin). Returns the slugs written.
function handleWrite(): string[] {
  const skillsDir = defaultSkillsDir(true);
  const slugs = stageSlugs();
  const compiledSet = new Set(slugs);
  for (const node of runnableStages()) {
    writeRunner(join(skillsDir, runnerDirName(node), "SKILL.md"), renderStageRunner(node));
  }
  writeRunner(join(skillsDir, INIT_RUNNER_DIR, "SKILL.md"), renderInitRunner());
  writeRunner(join(skillsDir, COMPOSE_RUNNER_DIR, "SKILL.md"), renderComposeRunner());
  // Prune stale stage-runner dirs: old per-init runners and runners for stages
  // now absent from the filtered graph because their plugin is disabled.
  const legacyBareSlugs = pluginOwnedStageSlugsForLegacy();
  const knownStages = new Set(loadStageGraphAll().map((s) => s.slug));
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(skillsDir, entry.name);
    const slug = generatedRunnerSlugForPrune(
      join(dir, "SKILL.md"),
      entry.name,
      stageRunnerSlugFromBody,
      legacyBareSlugs,
      knownStages,
    );
    if (slug && !compiledSet.has(slug)) rmSync(dir, { recursive: true, force: true });
  }
  return slugs;
}

type RunnerSlugParser = (body: string) => string | null;

function isLegacyGeneratedRunnerDirName(
  dirName: string,
  slug: string,
  legacyBareSlugs: ReadonlySet<string>,
): boolean {
  // One-release transition for markerless runners generated before the
  // provenance marker existed: core-owned generated runners used aidlc-<slug>,
  // while plugin-owned generated runners used the bare plugin-prefixed slug.
  return dirName === `aidlc-${slug}` || (legacyBareSlugs.has(slug) && dirName === slug);
}

// The slug of a skill dir whose SKILL.md drives one runner's command
// (parseSlug), with whether AI-DLC generated it: the generated-by marker, or a
// markerless runner's generated name. AI-DLC's main skill names
// `--stage reverse-engineering --single` in its prose and is not generated;
// neither is a project's own skill. Prune and the drift check both read runners
// through this.
function runnerSkill(
  skillMdPath: string,
  dirName: string,
  parseSlug: RunnerSlugParser,
  legacyBareSlugs: ReadonlySet<string>,
): { slug: string; generated: boolean } | null {
  if (!existsSync(skillMdPath)) return null;
  const body = readFileSync(skillMdPath, "utf-8");
  const slug = parseSlug(body);
  if (!slug) return null;
  return { slug, generated: hasRunnerGenMarker(body) || isLegacyGeneratedRunnerDirName(dirName, slug, legacyBareSlugs) };
}

// A skill AI-DLC did not write that drives a stage or scope this install does
// not have at all (`known`: every one installed, enabled or not), such as a
// team's playbook for a retired stage, is named once so the person knows it was
// left in place. A skill naming one the install has, as AI-DLC's main skill
// names Reverse Engineering's single run, is not, whatever the plugin selection.
function generatedRunnerSlugForPrune(
  skillMdPath: string,
  dirName: string,
  parseSlug: RunnerSlugParser,
  legacyBareSlugs: ReadonlySet<string>,
  known: ReadonlySet<string>,
): string | null {
  const runner = runnerSkill(skillMdPath, dirName, parseSlug, legacyBareSlugs);
  if (runner === null) return null;
  if (runner.generated) return runner.slug;
  if (!known.has(runner.slug)) console.error(`unmanaged skill, not pruned: ${dirName}`);
  return null;
}

function pluginOwnedStageSlugsForLegacy(): ReadonlySet<string> {
  return new Set(loadStageGraphAll().filter((s) => s.plugin).map((s) => s.slug));
}

function pluginOwnedScopeSlugsForLegacy(): ReadonlySet<string> {
  const all = loadScopeMetadataAll() as Record<string, { plugin?: string }>;
  return new Set(Object.entries(all).filter(([, front]) => front.plugin).map(([scope]) => scope));
}

// The command a stage-runner's SKILL.md drives:
// `aidlc-orchestrate next --stage <slug> --single`. Reading the slug from the
// body, not from compiled-set membership, is what lets the drift guard see
// ORPHANS: a generated runner whose slug is no longer a compiled stage. The
// scope-runners drive `--scope`, not `--stage`.
const SINGLE_RUNNER_MARKER = "--stage";
function stageRunnerSlugFromBody(body: string): string | null {
  if (!body.includes(SINGLE_RUNNER_MARKER) || !body.includes("--single")) return null;
  const m = body.match(/--stage\s+([a-z][a-z0-9-]*)\s+--single/);
  return m?.[1] ?? null;
}

// The on-disk stage-runner set: every skill dir that is a stage-runner AI-DLC
// generated (runnerSkill). Returns the slugs, compiled or not, so
// the caller can compute BOTH missing (compiled, no runner) AND orphan (runner,
// not compiled) divergences. Slugs are parsed from the command body because
// plugin-owned runner dirs intentionally do not have an `aidlc-` prefix.
function onDiskRunnerSlugs(): string[] {
  return onDiskRunnerEntries().map((e) => e.slug);
}

function onDiskRunnerEntries(): Array<{ slug: string; dir: string }> {
  const skillsDir = defaultSkillsDir();
  if (!existsSync(skillsDir)) return [];
  const found: Array<{ slug: string; dir: string }> = [];
  const legacyBareSlugs = pluginOwnedStageSlugsForLegacy();
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(skillsDir, entry.name);
    const runner = runnerSkill(join(dir, "SKILL.md"), entry.name, stageRunnerSlugFromBody, legacyBareSlugs);
    if (runner?.generated) found.push({ slug: runner.slug, dir });
  }
  return found;
}

// Stage-runner drift guard (t129's mechanism): the on-disk runner set must be
// EXACTLY the compiled stage-slug set — no stage missing a runner, no orphan
// runner for a stage the graph dropped. Exit 1 with a legible diff on any
// divergence so a stage added to the graph without regenerating runners fails
// loudly.
function handleCheck(): void {
  const compiledNodes = runnableStages();
  const compiled = compiledNodes.map((s) => s.slug);
  const compiledSet = new Set(compiled);
  const onDisk = new Set(onDiskRunnerSlugs());

  const missing = compiledNodes
    .filter((s) => !onDisk.has(s.slug))
    .sort((a, b) => a.slug.localeCompare(b.slug));
  const orphans = [...onDisk].filter((s) => !compiledSet.has(s)).sort();

  if (missing.length === 0 && orphans.length === 0) {
    console.log(
      `stage-runner set is in sync with the compiled stage graph (${compiled.length} runners).`,
    );
    return;
  }
  if (missing.length > 0) {
    console.log(`MISSING runners (stage in graph, no matching skill dir): ${missing.map((s) => `${s.slug} (${runnerDirName(s)})`).join(", ")}`);
  }
  if (orphans.length > 0) {
    console.log(`ORPHAN runners (skill drives --single stage with no matching stage): ${orphans.join(", ")}`);
  }
  console.log(`Run \`${aidlcDispatcherInvocation("gen runners")}\` to regenerate.`);
  process.exit(1);
}

// =========================================================================
// SCOPE-RUNNER HALF
// =========================================================================

function scopesDir(): string {
  return process.env.AIDLC_SCOPES_DIR ?? resolveHarnessPath(["scopes"]);
}

function defaultSkillsDir(mutable = false): string {
  return resolveSkillsPath([], { mutable });
}

// Codex has no frontmatter key for an explicit-only skill; its guard is an
// `agents/openai.yaml` beside SKILL.md (the same bytes harness/codex/emit.ts
// ships with every core runner), so a runner generated here is explicit-only
// too, as `disable-model-invocation: true` makes it on Claude, Cursor, and Copilot.
const CODEX_IMPLICIT_GUARD = "policy:\n  allow_implicit_invocation: false\n";

// A runner folder (or its SKILL.md) that is a link is left alone, like the
// skills folder itself.
function writeRunner(path: string, body: string): void {
  refuseLinkOnTheWay(runtimeProjectDir(), path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf-8");
  if (runtimeHarnessName() === "codex") {
    const guard = join(dirname(path), "agents", "openai.yaml");
    refuseLinkOnTheWay(runtimeProjectDir(), guard);
    mkdirSync(dirname(guard), { recursive: true });
    writeFileSync(guard, CODEX_IMPLICIT_GUARD, "utf-8");
  }
}

function scopeNamesInWrittenGrid(): ReadonlySet<string> {
  try {
    const parsed = JSON.parse(readFileSync(scopeGridPath(), "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return new Set();
    return new Set(Object.keys(parsed as Record<string, unknown>));
  } catch {
    return new Set();
  }
}

// Extract a simple scalar frontmatter field (inline or single-quoted/double-
// quoted). Unlike aidlc-lib.ts scalarField, this retains folded/block markers
// for readScopeFront to handle.
function scalarField(frontmatter: string, key: string): string {
  const re = new RegExp(`^${key}:\\s*(.*)$`, "m");
  const m = frontmatter.match(re);
  if (!m) return "";
  return m[1].trim().replace(/^["']|["']$/g, "");
}

interface ScopeFront {
  name: string;
  description: string;
  plugin?: string;
  runner?: boolean;
}

// Read a scope file's frontmatter. Throws on a missing frontmatter block or a
// missing `name` (the generator must never silently emit a malformed runner).
function readScopeFront(path: string): ScopeFront {
  const body = readFileSync(path, "utf-8");
  const fm = frontmatterBlock(body);
  if (fm === null) throw new Error(`Scope file missing frontmatter: ${path}`);
  const name = scalarField(fm, "name");
  if (!name) throw new Error(`Scope file ${path} missing required frontmatter: name`);
  if (!isScopeName(name)) {
    throw new Error(
      `Scope file ${path} has a name a scope cannot have. Rename the scope to ${SCOPE_NAME_RULE}.`,
    );
  }
  const plugin = scalarField(fm, "plugin");
  const runnerRaw = scalarField(fm, "runner");
  let runner: boolean | undefined;
  if (runnerRaw === "true" || runnerRaw === "false") runner = runnerRaw === "true";
  let description = scalarField(fm, "description");
  // Tolerate a folded/block description ('>' or '|') by stitching the first
  // non-empty continuation line — the runner description is one line anyway.
  if (description === ">" || description === "|" || description === ">-" || description === "|-") {
    const lines = fm.split(/\r?\n/);
    const idx = lines.findIndex((l) => /^description:/.test(l));
    description = "";
    for (let j = idx + 1; j < lines.length; j++) {
      if (/^\S/.test(lines[j])) break; // next top-level key
      const t = lines[j].trim();
      if (t.length > 0) { description = t; break; }
    }
  }
  const front: ScopeFront = { name, description };
  if (plugin) front.plugin = plugin;
  if (runner !== undefined) front.runner = runner;
  return front;
}

// Discover the shipped scope names (files sorted, platform-independent). Each
// scope file is read from scopesDir(); the canonical name is its `name`
// frontmatter field (not the filename, which carries the aidlc- prefix only
// for core scopes).
export function discoverScopes(): Record<string, ScopeFront> {
  const dir = scopesDir();
  const out: Record<string, ScopeFront> = {};
  const gridNames = scopeNamesInWrittenGrid();
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch (err) {
    console.error(`Warning: scope directory not readable at ${dir}: ${errorMessage(err)}`);
    files = [];
  }
  for (const f of files) {
    const front = readScopeFront(join(dir, f));
    if (!isPluginEnabled(front.plugin ?? "aidlc") && !gridNames.has(front.name)) continue;
    out[front.name] = front;
  }
  return out;
}

export function defaultScopeBatch(discovered: Record<string, ScopeFront> = discoverScopes()): string[] {
  return Object.keys(discovered)
    .filter((scope) => discovered[scope].runner === true)
    .sort();
}

function scopeRunnerDirName(scope: string, front: Pick<ScopeFront, "plugin">): string {
  return front.plugin ? scope : `aidlc-${scope}`;
}

// Render the SKILL.md body for one scope-runner. Spec-conformant frontmatter
// (`name` == dir name), NO `hooks:` block (the spine hooks are wired by the
// harness install, inherited by every runner), and a shell that runs the
// engine forwarding loop with the scope baked in.
export function renderRunner(scope: string, description: string): string {
  const front = discoverScopes()[scope];
  const dir = scopeRunnerDirName(scope, front ?? {});
  const entrySkill = treeEntrySkillInvocation();
  // Normalise the scope's one-line description into a sentence (trailing period)
  // so it reads cleanly when stitched between the lead-in and the packaging note.
  const raw = (description || `Run the AI-DLC workflow with the ${scope} scope`).trim();
  const desc = /[.!?]$/.test(raw) ? raw : `${raw}.`;
  // A plugin's shortcut (`/<scope>`) is no line the engine reads as one, so it forwards the words on every tree.
  const entry = entryFirstCommand() && !front?.plugin;
  return `---
name: ${dir}
generated-by: aidlc-runner-gen
description: >
  Run the AI-DLC workflow with the ${scope} scope baked in - no scope
  detection. ${desc} Packaging over \`${entrySkill} --scope ${scope}\`, which works
  without this skill.
argument-hint: "[description | --status | --stage <slug|#> | --phase <name|#>]"
user-invocable: true
${nativeRunnerFrontmatter()}\
---

# AI-DLC - ${scope} scope

Drive the AI-DLC engine with the **${scope}** scope fixed. This is the same
deterministic forwarding loop the \`${entrySkill}\` orchestrator runs, with \`--scope
${scope}\` baked into the first \`next\` so scope detection is skipped. The
engine owns all routing; the conductor persona arrives in the \`conductor_persona\`
field of the first \`run-stage\`, or of the first rules part when it is sent
ahead of that run-stage. Adopt it for the whole run.

## The loop

1. \`directive = ${aidlcToolInvocation("orchestrate")} next ${entry ? `--entry --scope ${scope}` : `--scope ${scope} $ARGUMENTS`}\`${entry
  ? ", whatever they typed after the command:\n   AI-DLC reads their line from its own record."
  : ""}
2. Before acting on each directive, read
   \`${harnessDir()}/aidlc-common/protocols/stage-protocol.md\` once per session,
   then read every
   \`${harnessDir()}/aidlc-common/protocols/stage-protocol-<module>.md\` named by
   \`directive.protocol_modules\`. Load every listed module before acting; skip
   only a module already loaded earlier in this session. Then act on
   \`directive.kind\` exactly as the orchestrator does (load-steering / run-stage /
   invoke-swarm / ask / print / error / done). A \`load-steering\` directive
   brings a stage's rules in parts ahead of its \`run-stage\` (most stages on
   GitHub Copilot): apply \`directive.rules_content\` in array order and keep it
   as that stage's rules, adopt \`conductor_persona\` when the part carries it,
   then run \`${aidlcToolInvocation("orchestrate")} continue <directive.receipt>\`
   (copy the 8-character receipt printed at the top of the directive, never
   rebuild it) and act on the directive it returns. Never \`report\` a part or
   tell the user about it. Every engine \`ask\` carries \`ask_type\` and
   \`response_route\`: \`next\` follows the chosen command, \`command\` runs
   \`resume_command\` only when the human chooses to resume and then re-runs
   \`next\`, \`claim\` follows the Unit claim
   contract, and \`execute-remedy\` offers only executable guard remedies and
   executes the human-selected command or action. An empty remedy list is
   terminal; wait for the human and invent no report, receipt, reset, or decision.
   For \`intent-pick\`, choose the \`select_commands\` entry by its exact
   \`selector\` and execute its complete \`command\` verbatim, never by selector
   interpolation. Scope and compose commands retain \`--request <8hex id>\`;
   never append the request text. The ask names the request only by id (a
   pasted \`<document>\` block stays in the question store as data),
   while \`question\` echoes at most 240 characters, ending in \`...\`. The engine
   carries the request through a second \`new-work-routing\` ask (a question of
   its own) on any harness and through compose/creation handoffs until creation
   succeeds; a repeated answer carries on with the work it started instead of
   creating it twice.
   That ask carries its routes as \`new_intent_command\`, \`scope_commands\`,
   \`compose_command\`, and \`continue_command\` for the active workflow or (with
   \`available_intents\`) \`select_commands\` and \`reshape_commands\`; run the chosen one verbatim and
   preserve its description and scope; an unselected intent with new work waiting
   is not an \`intent-pick\`.
   Legacy Plan Approval recovery keeps its explicit bare-\`next\` choice.
   Never use \`report\` as a fallback for an engine ask answer; a selected guard
   remedy may still explicitly name a stage report.
3. \`${aidlcToolInvocation("orchestrate")} report --stage <directive.stage> --result <outcome> [--user-input '<text>']\` only after acting on a stage directive. A redo, jump, or start-fresh request on re-entry is the sole non-stage report round-trip and uses \`report --result resumed --choice <redo|jump|fresh>\`.
${entry
  ? `4. Every pass after step 1 runs bare \`${aidlcToolInvocation("orchestrate")} next\`, with no
   \`--scope\` and nothing else after it. Keep going`
  : `4. Pass \`$ARGUMENTS\` only to the first \`next\` in step 1: every later pass runs
   bare \`${aidlcToolInvocation("orchestrate")} next\`, with no \`--scope\` and no
   \`$ARGUMENTS\` (repeating them would redo a jump or a setting the person
   already asked for). Keep going`} until \`directive.kind == done\`. A \`done\`
   without \`directive.workflow_continues\` is the real end: present the
   completion summary and stop. A \`done\` that carries it only recorded a step:
   run that bare \`next\` at once and act on what it returns, with no completion
   summary. If the person's reply that led to that step also asked to stop the
   workflow there for now (not to pause on one decision inside the work), run
   \`${aidlcToolInvocation("orchestrate")} park --person-asked\` instead and act on its
   \`parked\` directive.

${entry
  ? "That first `next --entry` carries none of the person's words, which AI-DLC reads from its own record,\nflags included; the `--scope` from the"
  : `On that first \`next\`, pass \`$ARGUMENTS\` through verbatim after \`--scope ${scope}\`; the engine parses
any flags (\`--status\`, \`--stage\`, …) and the \`--scope\` from the`}
state file always wins on an existing workflow, so re-running a started workflow
resumes it. To run a different scope, use \`${entrySkill} --scope <other>\` instead.

## Starting unrelated new work?

${entry ? "Before step 1" : "Before you forward `$ARGUMENTS` on step 1"}, make the SAME recognise-vs-route
judgment the \`${entrySkill}\` orchestrator makes: does this input **continue** the
active intent, or does it describe a **genuinely new, unrelated** piece of work?
This matters most when the active intent is already **complete**: then \`next\`
correctly returns \`done\` (the engine never creates alongside a live intent
without the confirmed new-work route), and the loop above would simply stop. New work is NOT a
continuation; the escape hatch is \`next --new-intent\`.

This recognition and conductor-authored offer apply only before an engine ask
is emitted. Once an ask exists, follow its typed route and supplied commands,
preserving any \`--request\` id rather than rebuilding the request.

- Treat the input as new-work ONLY when it clearly
  names a distinct feature/bug/unit unrelated to the active intent's subject
  (\`${aidlcDispatcherInvocation("intent list")} --json\` gives its \`slug\` and
  \`status\`).
- **On genuine new-work, OFFER, never auto-create.** Present a
  structured question showing the active intent and the proposed new one, **including
  the scope you'd give the new intent**. Default that scope to this runner's baked
  \`${scope}\` (the new work is likely the same flavour that made the user reach for
  this command), but if the new work clearly fits a DIFFERENT scope, propose that
  instead, and name it so the human can correct it. **Lead the affirmative option
  with "Yes"** (e.g. "Yes, start a second intent"). Never create it without
  their explicit yes.
- **On CONFIRM**, re-run \`next\` with \`--new-intent\`, the confirmed scope, and the
  new-work text:

  \`\`\`bash
  ${aidlcDispatcherInvocation("orchestrate next")} --new-intent --scope <the confirmed scope> '<the new-work description>'
  \`\`\`

  The engine returns a \`print\` directive naming the \`intent-create\` command
  (with the \`--label '<2-3 word kebab essence>'\` placeholder). Act on it exactly
  as the loop's \`print\` handling describes: create the intent, then re-run
  \`next\` and carry on into the new work's first stage in this chat. The line
  about starting it in a clean chat is an option for the person, never a stop.
- **On DECLINE**, proceed with the active intent, the normal loop above.
`;
}

function scopeRunnerPath(skillsDir: string, scope: string): string {
  const front = discoverScopes()[scope];
  return join(skillsDir, scopeRunnerDirName(scope, front ?? {}), "SKILL.md");
}

// Resolve the batch of scopes to generate: --all → every shipped scope;
// otherwise scopes whose frontmatter declares `runner: true`.
function resolveBatch(all: boolean, discovered: Record<string, ScopeFront>): string[] {
  if (all) return Object.keys(discovered).sort();
  return defaultScopeBatch(discovered);
}

function parseScopeArgs(argv: string[]): { check: boolean; all: boolean; out: string | null } {
  let check = false;
  let all = false;
  let out: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") check = true;
    else if (a === "--all") all = true;
    else if (a === "--out" && i + 1 < argv.length) { out = argv[++i]; }
  }
  return { check, all, out };
}

function handleScopes(rest: string[]): void {
  const { check, all, out } = parseScopeArgs(rest);
  const skillsDir = out ?? defaultSkillsDir(!check);
  const discovered = discoverScopes();
  const batch = resolveBatch(all, discovered);

  if (batch.length === 0) {
    if (pluginsEnabled() === null) {
      console.error(
        `Warning: no scope-runner batch resolved from ${scopesDir()}. ` +
          "No pruning performed. Likely causes: no scope files with runner:true found, " +
          "or the scope directory is missing or mispointed.",
      );
      console.log("No scope files with runner:true found; nothing to generate.");
      return;
    }
    if (!check) pruneScopeRunners(skillsDir, new Set());
    console.log(
      check
        ? "No enabled scope files with runner:true; nothing to check."
        : "No enabled scope files with runner:true; pruned stale scope-runners; nothing to generate.",
    );
    return;
  }

  if (check) {
    const drift: string[] = [];
    for (const scope of batch) {
      const path = scopeRunnerPath(skillsDir, scope);
      const want = renderRunner(scope, discovered[scope].description);
      if (!existsSync(path)) {
        drift.push(`missing runner: ${path}`);
        continue;
      }
      const got = readFileSync(path, "utf-8");
      if (got !== want) drift.push(`stale runner: ${path}`);
    }
    if (drift.length > 0) {
      console.error("Scope-runner drift detected:");
      for (const d of drift) console.error(`  ${d}`);
      console.error(
        `Re-run \`${aidlcDispatcherInvocation("gen runner-scopes")}\` to regenerate.`,
      );
      process.exit(1);
    }
    console.log(`OK - ${batch.length} scope-runner(s) in sync: ${batch.join(", ")}`);
    return;
  }

  for (const scope of batch) {
    const path = scopeRunnerPath(skillsDir, scope);
    writeRunner(path, renderRunner(scope, discovered[scope].description));
    console.log(`wrote ${path}`);
  }
  pruneScopeRunners(skillsDir, new Set(batch));
  console.log(`Generated ${batch.length} scope-runner(s): ${batch.join(", ")}`);
}

// A plan shortcut's step 1 names its scope: `next --scope <slug>` on every
// tree (and in a Claude Code file an older AI-DLC wrote), `next --entry --scope
// <slug>` on Claude Code.
function scopeRunnerSlugFromBody(body: string): string | null {
  const m = body.match(
    /(?:aidlc\s+engine\s+orchestrate|aidlc-orchestrate\.ts)\s+next\s+(?:--entry\s+)?--scope\s+([a-z][a-z0-9-]*)\b/,
  );
  return m?.[1] ?? null;
}

function pruneScopeRunners(skillsDir: string, keep: ReadonlySet<string>): void {
  if (!existsSync(skillsDir)) return;
  const legacyBareSlugs = pluginOwnedScopeSlugsForLegacy();
  const knownScopes = new Set(Object.keys(loadScopeMetadataAll()));
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(skillsDir, entry.name);
    const slug = generatedRunnerSlugForPrune(
      join(dir, "SKILL.md"),
      entry.name,
      scopeRunnerSlugFromBody,
      legacyBareSlugs,
      knownScopes,
    );
    if (slug && !keep.has(slug)) rmSync(dir, { recursive: true, force: true });
  }
}

// =========================================================================
// DISPATCH
// =========================================================================

export function main(argv: string[]): void {
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case "write": {
      const written = handleWrite();
      console.log(`Wrote ${written.length} stage-runner dirs under skills/.`);
      break;
    }
    case "check":
      handleCheck();
      break;
    case "list":
      console.log(stageSlugs().join("\n"));
      break;
    case "scopes":
      handleScopes(rest);
      break;
    default:
      console.error(
        `Unknown subcommand: ${subcommand ?? "(none)"}. Valid: write, check, list, scopes`,
      );
      process.exit(1);
  }
}

/** Regenerate both runner families without writing CLI progress to stdout. */
export function regenerateRunnerSurfaces(): void {
  const priorLog = console.log;
  const priorError = console.error;
  try {
    console.log = () => {};
    console.error = () => {};
    handleWrite();
    handleScopes([]);
  } finally {
    console.log = priorLog;
    console.error = priorError;
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`aidlc-runner-gen: ${errorMessage(e)}`);
    process.exit(1);
  }
}
