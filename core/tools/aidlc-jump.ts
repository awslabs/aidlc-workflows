import { spawnSync } from "node:child_process";
import { projectDirFlag, settleClaudeTurnsFirst } from "./aidlc-claude-turn-pending.ts";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendAuditEntry } from "./aidlc-audit.ts";
import { personGitNameField } from "./aidlc-git-name.ts";
import { jumpDirection, REVERSE_ENGINEERING_REDO_LEAD } from "./aidlc-record-core.ts";
import { beforePerUnitBlock, withStageProgressRow } from "./aidlc-graph.ts";
import { JUMP_LINE_TO_CALLER_ENV } from "./aidlc-locks.ts";
import { keptSinceFinished } from "./aidlc-message-store.ts";
import { isNonAnswer } from "./aidlc-reply-reader.ts";
import { readReviewArtifactContexts } from "./aidlc-review-brief.ts";
import { DEFAULT_SUBPROCESS_TIMEOUT_MS } from "./aidlc-runtime-budget.ts";
import { bunLaunchFlags, isCompiledExecutable } from "./aidlc-runtime-paths.ts";
import { stageLabel } from "./aidlc-validity.ts";
import {
  addedStagesPassedOver,
  addPendingPersonLines,
  approvedConstructionUnits,
  type CheckboxState,
  constructionCheckpointsApply,
  countCheckboxes,
  emitError,
  errorMessage,
  extractMarkdownSection,
  findStageBySlug,
  isAutonomousConstructionDecision,
  firstInScopeStageOfPhase,
  getField,
  isPerUnitStage,
  isoTimestamp,
  loadScopeMapping,
  loadStageGraph,
  nextInScopeStage,
  PHASE_NUMBERS,
  PHASES,
  parseCheckboxes,
  parseStateStageSuffixes,
  readActiveDirectiveMarker,
  readStateFile,
  reviewArtifactEntries,
  resolveProjectDir,
  resolveStage,
  resolveWorkflowSelection,
  type StageEntry,
  updateIntentStatus,
  withAuditLock,
  setCheckbox,
  removeField,
  setField,
  setPhaseProgress,
  stageIndex,
  sourceBaselineAuditFields,
  workspaceBaselineStageSlugs,
  toPosix,
  UNIT_NAME_REGEX,
  writeStateFile,
  REDO_REUSE_SOURCE,
  answerModeStageStartedFields,
  type GateReply,
  personsGateReply,
  personsWordsText,
  resolveInvokingSessionId,
  windowMessageIds,
  claimAttemptFields,
  effectiveUnitGateRhythm,
  isTeamUnitOwnership,
  unitMajorConstructionStageSlugs,
  unitSkippedItsCode,
} from "./aidlc-lib.js";

// The EFFECTIVE per-stage action: the live state file's EXECUTE/SKIP suffix
// (a recomposed plan) wins over the static scope grid - the same resolution
// rule the router applies (nextInScopeStage's override seam). Every jump-side
// grid read goes through this so a jump and an advance can never disagree
// about which stages are on the plan.
function effectiveAction(
  suffixes: Map<string, "EXECUTE" | "SKIP">,
  scopeMapping: { stages: Record<string, string> },
  slug: string,
): string | undefined {
  return suffixes.get(slug) ?? scopeMapping.stages[slug];
}

const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));

// --- Audit emission helper ---
function emitAudit(
  pd: string,
  eventType: string,
  fields: Record<string, string>
): void {
  appendAuditEntry(eventType, fields, pd);
}

function stageArtifactPaths(pd: string, stage: StageEntry): string[] {
  const entries = reviewArtifactEntries(pd, stage) ?? [];
  return [...new Set(entries.map((entry) =>
    entry.path === null
      ? entry.logicalPath
      : toPosix(relative(pd, entry.path))
  ))].sort();
}

function existingStageArtifactPaths(pd: string, stage: StageEntry): string[] {
  return stageArtifactPaths(pd, stage).filter((path) =>
    existsSync(resolveProjectPath(pd, path))
  );
}

function resolveProjectPath(pd: string, path: string): string {
  return resolve(pd, path);
}

// The reviews a backward jump invalidates, named as `<artifact>#Review` where
// `<artifact>` is the reviewed artifact: the record-backed reviews the brief
// renders for the stage plus, for migration, any legacy embedded `## Review`
// section still sitting in a declared artifact.
function stageReviewPaths(pd: string, stage: StageEntry): string[] {
  const paths = new Set<string>();
  if (stage.reviewer) {
    try {
      for (const context of readReviewArtifactContexts(pd, stage)) {
        paths.add(`${context.artifact}#Review`);
      }
    } catch {
      // A malformed review is not a reason to refuse the jump; the embedded
      // scan below still names what it can.
    }
  }
  for (const path of existingStageArtifactPaths(pd, stage)) {
    try {
      if (
        extractMarkdownSection(
          readFileSync(resolveProjectPath(pd, path), "utf-8"),
          "## Review",
        ).length > 0
      ) {
        paths.add(`${path}#Review`);
      }
    } catch {
      // unreadable artifact: nothing to name
    }
  }
  return [...paths].sort();
}

// --- CLI entry point ---

let projectDir: string | undefined;

export async function main(argv: string[]): Promise<void> {
  // A turn Claude Code started itself is settled before this command reads a turn.
  settleClaudeTurnsFirst(resolveProjectDir(projectDirFlag(argv)));
  const rawArgs = [...argv];

  const filteredArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === "--project-dir" && i + 1 < rawArgs.length) {
      projectDir = rawArgs[i + 1];
      i++;
    } else {
      filteredArgs.push(rawArgs[i]);
    }
  }

  const subcommand = filteredArgs[0];

  try {
    switch (subcommand) {
      case "resolve":
        handleResolve(filteredArgs.slice(1));
        break;
      case "execute":
        await handleExecute(filteredArgs.slice(1));
        break;
      case "reopen":
        handleReopen(filteredArgs.slice(1));
        break;
      default:
        error(`Unknown subcommand: ${subcommand}. Valid: resolve, execute, reopen`);
    }
  } catch (e) {
    error(errorMessage(e));
  }
}

// What a forward jump does to each unit of a unit-at-a-time Construction: per
// unit, the steps it skips and the ones it starts over (forwardJumpUnitSteps).
export interface ForwardJumpUnitSteps {
  skipped: readonly (readonly [string, readonly string[]])[];
  redone: readonly (readonly [string, readonly string[]])[];
}

// A forward jump says, in the person's terms, what it passed over and how to
// come back: jumping back to where they were resets those stages again. In a
// Construction that runs one unit at a time it names, per unit, the steps it
// skips and the ones that start over, and the way back is the earliest
// skipped step. When it skips Code Generation after a Unit checkpoint was
// approved, it says those approvals no longer count. A plugin's stage is named
// by its slug, never by its own display text.
export function forwardJumpNotice(
  target: { slug: string; name: string; plugin?: string },
  skipped: readonly { slug: string; name: string; plugin?: string }[],
  cameFrom: string,
  units: ForwardJumpUnitSteps | null = null,
  wayBack = true,
  approvalsLost = false,
): string {
  const and = (names: readonly string[]): string =>
    names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const label = (slug: string): string => stageLabel(stageOrNone(slug), slug) ?? slug;
  // The per-unit steps are said per unit below. With no unit sentence to say
  // (every unit finished them, at the one late question), the jump skips those
  // stages' approval, and the stage list names them.
  const perUnit = units !== null && units.skipped.length + units.redone.length > 0;
  const names = skipped
    .filter((node) => !perUnit || !isPerUnitStage(node))
    .map((node) => stageLabel(node, node.slug))
    .filter((name): name is string => name !== null);
  const list = and(names);
  // Units with the same steps share one sentence.
  const groups = (steps: ForwardJumpUnitSteps["skipped"]): [string, string[]][] => {
    const byWhat = new Map<string, string[]>();
    for (const [unit, own] of steps) {
      const what = and(own.map(label));
      byWhat.set(what, [...(byWhat.get(what) ?? []), unit]);
    }
    return [...byWhat];
  };
  const who = (unitNames: string[]): string => `unit${unitNames.length === 1 ? "" : "s"} ${and(unitNames)}`;
  const sentences = units === null ? [] : [
    ...groups(units.skipped).map(([what, unitNames]) => `Skipped for ${who(unitNames)}: ${what}.`),
    ...(units.skipped.length > 0 ? ["Their files stay."] : []),
    ...groups(units.redone).map(([what, unitNames]) =>
      `Starting over for ${who(unitNames)}, which need${unitNames.length === 1 ? "s" : ""} your approval again: ${what}.`),
  ];
  const earliest = units?.skipped.map(([, steps]) => steps[0]).sort((a, b) => stageIndex(a) - stageIndex(b))[0];
  const back = earliest ?? cameFrom;
  return [
    `Moved to ${stageLabel(target, target.slug) ?? "that stage"}${list ? `; skipped ${list}` : ""}.`,
    ...sentences,
    ...(approvalsLost ? ["With Code Generation skipped, the Unit checkpoints already approved no longer count."] : []),
    ...(wayBack ? [`You can go back to ${stageLabel(stageOrNone(back), back) ?? "where you were"} any time.`] : []),
  ].join(" ");
}

// A stage by slug, or none when the graph cannot be read: the line then says
// the slug, as stageLabel does for a stage it does not know.
function stageOrNone(slug: string): { slug: string; name: string; plugin?: string } | undefined {
  try {
    return findStageBySlug(slug);
  } catch {
    return undefined;
  }
}

// A backward jump says where it moved and how to return: the forward jump back
// to the step the person was on. It rides the next step the agent speaks from,
// because the backward instruction stays as the guard recovery knows it.
export function backwardJumpNotice(
  target: { slug: string; name: string; plugin?: string },
  from: { slug: string; name: string; plugin?: string },
): string {
  return `Moved back to ${stageLabel(target, target.slug) ?? "that stage"}. ` +
    `You can return to ${stageLabel(from, from.slug) ?? "where you were"} any time.`;
}

// The redo `next` makes for Reverse Engineering owed behind the stage the
// person is on (they said this is existing code) says what comes next. Kept
// here, where it starts, so a skip asked for before it never hears it. It is
// said before the person next replies, which is at that stage's gate while it
// still waits on their approval, so it reads true before the documenting, at
// the gate, and after a revise. A skip of the stage leaves it out of the lines
// that come back (handleReport).
export function reverseEngineeringRedoNotice(from: { slug: string; name: string; plugin?: string }): string {
  return `${REVERSE_ENGINEERING_REDO_LEAD}${stageLabel(from, from.slug) ?? "where we were"}.`;
}

if (import.meta.main) {
  void main(process.argv.slice(2));
}

// --- Parse named flags ---

function parseFlags(
  args: string[]
): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--") && i + 1 < args.length) {
      flags[args[i].slice(2)] = args[i + 1];
      i++;
    }
  }
  return flags;
}

// --- Subcommand: reopen ---
//
// Reopen one per-unit stage for the named Units only (#1411). Construction that
// runs one unit at a time keeps Current Stage on the first per-unit stage, so a
// jump back to a stage a Unit already finished would be a stage-wide jump that
// starts every Unit's finished work over. Reopening writes, per Unit, the same
// Unit-scoped GATE_REJECTED a Unit checkpoint's Request Changes writes: a new
// attempt for exactly that Unit and stage, so the walk takes only that Unit
// through it again. Every other Unit keeps its finished, approved work. Inside
// the walk nothing else changes: no checkbox, no Current Stage, no files. Once
// the walk has moved on to a later stage, the work moves back to the target.
// `--via change` is a change the person asked for (at the open late question,
// a recovery question's Request Changes, or a jump back the agent read as one):
// the rows keep their words as the change, with the messages they came in.
// The active Unit's lifecycle mirror is dropped; the next `unit start` writes
// it again.

// Work moved back to Running from Completed is in flight again on the work
// list (intents.json, which `intent list` and the running-work readers show),
// as a scope change's reopen puts it; finishing again marks it complete. One
// place for every move of the jump tool, under the workspace lock the registry
// write asks for.
function backInFlight(pd: string, before: string, after: string): void {
  if (getField(before, "Status")?.trim() !== "Completed" || getField(after, "Status")?.trim() !== "Running") return;
  const { intent, space } = resolveWorkflowSelection(pd);
  if (intent !== null) withAuditLock(pd, () => updateIntentStatus(pd, intent, "in-flight", space));
}

// The change the person asked for, in their words. On finished work the
// human-turn hook keeps their messages beside the record and writes no turn on
// them, so the change is every message of theirs kept there since the finish
// (keptSinceFinished, the window the guard let this reopen through on), read
// as personsGateReply reads a gate's window: their words joined in order, only
// when the engine names this chat and none was cut, beside every message's id.
function changeAsked(pd: string, content: string, stage: string): GateReply {
  const session = resolveInvokingSessionId(pd);
  const reply = personsGateReply(pd, session, stage);
  if (reply.words !== null || getField(content, "Status")?.trim() !== "Completed") return reply;
  const kept = keptSinceFinished(pd);
  // With no chat named, several chats' messages are nobody's to name, as at a gate.
  if (kept.length === 0 || (session === null && new Set(kept.map((message) => message.session)).size > 1)) return reply;
  const said = kept
    .map((message) => (message.words ? personsWordsText(message.words) : ""))
    .filter((text) => !isNonAnswer(text));
  const whole = session !== null && kept.every((message) => message.cut !== true);
  return {
    words: whole && said.length > 0 ? said.join("\n") : null,
    messageId: kept.at(-1)?.id ?? null,
    replies: kept.map((message) => ({ id: message.id, at: message.at })),
    elsewhere: [],
  };
}

function handleReopen(args: string[]): void {
  const flags = parseFlags(args);
  const pd = resolveProjectDir(projectDir);
  let content = readStateFile(pd);
  const stateBefore = content;
  const targetSlug = flags.target;
  const units = (flags.units ?? "").split(",").map((unit) => unit.trim()).filter(Boolean);
  if (!targetSlug || units.length === 0) {
    error("Usage: reopen --target <slug> [--stages <slug[,slug...]>] --units <unit[,unit...]> [--via redo|change] [--scope <scope>]");
  }
  // `--via redo`: a redo of the step on re-entry, not a jump (the person's
  // Redo, or the redo the engine hands the agent for a Unit's step).
  // `--via change`: the person asked for a change to these Units' step.
  if (flags.via !== undefined && flags.via !== "redo" && flags.via !== "change") {
    error(`Unknown --via: ${flags.via} (only "redo" or "change")`);
  }
  const targetStage = findStageBySlug(targetSlug);
  if (!targetStage || !isPerUnitStage(targetStage)) error(`Not a per-unit stage: ${targetSlug}`);
  // The target and the later per-unit steps it reopens with it.
  const stages = (flags.stages ?? targetSlug).split(",").map((slug) => slug.trim()).filter(Boolean);
  if (stages[0] !== targetSlug) error(`--stages must start with the target "${targetSlug}"`);
  for (const slug of stages) {
    const stage = findStageBySlug(slug);
    if (!stage || !isPerUnitStage(stage)) error(`Not a per-unit stage: ${slug}`);
  }
  for (const unit of units) {
    if (!UNIT_NAME_REGEX.test(unit)) error(`Invalid Unit name: ${unit}`);
  }
  const stageName = targetStage.name ?? targetSlug;
  // A change is kept in the person's own words, from the gate they answered,
  // with the messages they came in, as a gate's Request Changes row names them.
  const gateStage = getField(content, "Current Stage")?.trim() ?? targetSlug;
  const change = flags.via === "change" ? changeAsked(pd, content, gateStage) : null;
  // From a later stage of the same phase (Build and Test, say) the work moves
  // back to the target as a backward jump moves it, but with no STAGE_JUMPED or
  // STAGE_STARTED: only these Units start the step again. Each Unit's row names
  // the stage the work moved back from, the one record of that move (the Kiro
  // IDE audit-sync hook reads it).
  const current = getField(content, "Current Stage")?.trim() ?? "";
  const from = findStageBySlug(current);
  // While Construction runs on its own, the loop-back from Build and Test
  // reopens Units with nobody at the keyboard: those rows name nobody. A
  // change stands on the person's own reply at the gate.
  const theirs = flags.via === "change" || !isAutonomousConstructionDecision(content, targetStage.phase);
  let stagesReset: string[] = [];
  let movedFrom: string | undefined;
  // Work whose walk ended on the target or a later stage of its phase (Units
  // built one at a time, the stages after Code Generation skipped) is put back
  // to Running on the target, as a redo or backward jump puts it, so `next`
  // takes these Units' step again; still only they start it over.
  const finishedHere = getField(content, "Status")?.trim() === "Completed" && !!from &&
    from.phase === targetStage.phase && stageIndex(current) >= stageIndex(targetSlug);
  const fromLater = from && !isPerUnitStage(from) && from.phase === targetStage.phase &&
    stageIndex(current) > stageIndex(targetSlug);
  if (fromLater || finishedHere) {
    const scope = flags.scope || getField(content, "Scope") || "feature";
    const scopeMapping = loadScopeMapping()[scope];
    if (!scopeMapping) error(`Unknown scope: ${scope}`);
    const suffixes = scope === (getField(content, "Scope") || "")
      ? parseStateStageSuffixes(content)
      : new Map<string, "EXECUTE" | "SKIP">();
    const direction = stageIndex(current) === stageIndex(targetSlug) ? "redo" : "backward";
    const moved = movedState(content, targetSlug, targetStage, direction, scope, suffixes, scopeMapping);
    content = moved.content;
    stagesReset = moved.stagesReset;
    if (current !== targetSlug) movedFrom = current;
  }
  for (const unit of units) {
    emitAudit(pd, "GATE_REJECTED", {
      Stage: targetSlug,
      "Gate Stages": stages.join(", "),
      "Gate Scope": isTeamUnitOwnership(content) ? effectiveUnitGateRhythm(pd, content) : "unit-end",
      Unit: unit,
      ...claimAttemptFields(pd, unit),
      // Marks the row as a redo or the person's jump, or the change they asked
      // for at the gate.
      Reopen: flags.via ?? "jump",
      ...(flags.via === "change" ? { "User Input": "Request Changes" } : {}),
      Feedback: flags.via === "redo"
        ? `Redid ${stageName} for unit ${unit} (redo on re-entry).`
        : flags.via === "change"
          ? change?.words ?? `Reopened ${stageName} for unit ${unit} for a change.`
          : `Reopened ${stageName} for unit ${unit} (/aidlc --stage ${targetSlug}).`,
      ...(change?.messageId ? { "Message Id": change.messageId } : {}),
      ...(change ? windowMessageIds(change) : {}),
      ...(movedFrom ? { "Moved From": movedFrom } : {}),
      ...(theirs ? personGitNameField(pd) : {}),
    });
    // A redo answers the re-use question for this Unit's step too: recorded
    // here, so the reopened step redoes it without asking again.
    if (flags.via === "redo") {
      emitAudit(pd, "ARTIFACT_REUSED", {
        Stage: targetSlug,
        Decision: "redo",
        Artifacts: `construction/${unit}/${targetSlug}/`,
        Unit: unit,
        Source: REDO_REUSE_SOURCE,
      });
    }
  }
  for (const field of ["Active Unit", "Unit Stage", "Unit State", "Unit Pause Reason", "Unit Next Action"]) {
    content = removeField(content, field);
  }
  content = setField(content, "Last Updated", isoTimestamp());
  writeStateFile(pd, content);
  backInFlight(pd, stateBefore, content);
  console.log(JSON.stringify({
    reopened: targetSlug, stages, units, ...(stagesReset.length > 0 ? { stages_reset: stagesReset } : {}),
    state_updated: true, audit_appended: true,
  }));
}

// --- Subcommand: resolve ---

function handleResolve(args: string[]): void {
  // --allow-skipped: resolve a --stage target the plan skips instead of
  // refusing it, marked target_skipped, so the engine can put it back on the
  // plan before the jump (the person asked for that stage by name).
  const allowSkipped = args.includes("--allow-skipped");
  const flags = parseFlags(args.filter((arg) => arg !== "--allow-skipped"));
  const pd = resolveProjectDir(projectDir);
  const content = readStateFile(pd);

  const scope = flags.scope || getField(content, "Scope") || "feature";
  const scopeMapping = loadScopeMapping()[scope];
  if (!scopeMapping) error(`Unknown scope: ${scope}`);
  // The live plan's per-stage suffix overrides (a recomposed plan) - every
  // grid read below resolves through effectiveAction so a suffix-promoted
  // stage is jumpable and a suffix-SKIPped one is refused, matching the
  // router's own resolution. ONLY when the resolved scope IS the state's own
  // scope: an explicit `--scope <other>` asks about a DIFFERENT scope's plan,
  // and the state's suffixes describe the current plan, not that one.
  const suffixes =
    scope === (getField(content, "Scope") || "")
      ? parseStateStageSuffixes(content)
      : new Map<string, "EXECUTE" | "SKIP">();

  const currentSlug = getField(content, "Current Stage") || "state-init";
  const currentStage = resolveStage(currentSlug);
  if (!currentStage) error(`Cannot resolve current stage: ${currentSlug}`);

  // Resolve target
  let targetStage: StageEntry | null = null;
  let targetSkipped = false;

  if (flags.stage) {
    targetStage = resolveStage(flags.stage) || null;
    if (!targetStage) error(`Unknown stage: ${flags.stage}`);

    // Check if target is on the EFFECTIVE plan (suffix override wins).
    if (effectiveAction(suffixes, scopeMapping, targetStage.slug) === "SKIP") {
      if (!allowSkipped) {
        error(
          `Stage "${targetStage.slug}" is skipped for scope "${scope}". Use \`next --stage ${targetStage.slug}\`, which handles a stage the plan skips.`
        );
      }
      targetSkipped = true;
    }
  } else if (flags.phase) {
    const phaseInput = flags.phase.toLowerCase();
    const canonicalPhase =
      PHASE_NUMBERS[phaseInput] ||
      ((PHASES as readonly string[]).includes(phaseInput) ? phaseInput : null);
    if (!canonicalPhase) error(`Unknown phase: ${flags.phase}`);

    // The first EFFECTIVE-EXECUTE stage of the phase: walk the full graph in
    // order applying the suffix override, so a recomposed plan targets the
    // stage the router would actually run first. Falls back to the static
    // firstInScopeStageOfPhase result when no suffix touches the phase (the
    // two agree on an unrecomposed plan).
    const graphForPhase = loadStageGraph();
    targetStage =
      graphForPhase.find(
        (s) =>
          s.phase === canonicalPhase &&
          effectiveAction(suffixes, scopeMapping, s.slug) === "EXECUTE",
      ) ?? firstInScopeStageOfPhase(canonicalPhase, scope);
    if (!targetStage) {
      error(
        `Phase "${canonicalPhase}" has no executable stages for scope "${scope}".`
      );
    }
  } else {
    error("Usage: resolve --stage <slug|#> [--allow-skipped] or --phase <name|#> [--scope <scope>]");
  }

  const graph = loadStageGraph();
  const direction = jumpDirection(graph, currentStage.slug, targetStage.slug);

  // Compute affected stages (against the EFFECTIVE plan, not the static grid)
  let affectedSlugs: string[] = [];

  if (direction === "forward") {
    const moved = movedState(content, targetStage.slug, targetStage, direction, scope, suffixes, scopeMapping,
      keepsTeamUnitStagesOpen(content, scope, targetStage.slug));
    affectedSlugs = moved.stagesSkipped;
  } else if (direction === "backward") {
    const targetIdx = stageIndex(targetStage.slug);
    for (let i = targetIdx; i < graph.length; i++) {
      if (effectiveAction(suffixes, scopeMapping, graph[i].slug) === "EXECUTE") {
        affectedSlugs.push(graph[i].slug);
      }
    }
  }
  // redo: only the target itself

  console.log(
    JSON.stringify({
      target_slug: targetStage.slug,
      target_phase: targetStage.phase.toUpperCase(),
      target_number: targetStage.number,
      target_name: targetStage.name,
      current_slug: currentStage.slug,
      current_number: currentStage.number,
      direction,
      affected_stages: affectedSlugs,
      ...(targetSkipped ? { target_skipped: true } : {}),
      valid: true,
    })
  );
}

function keepsTeamUnitStagesOpen(content: string, scope: string, targetSlug: string): boolean {
  if (!isTeamUnitOwnership(content)) return false;
  const unitStages = unitMajorConstructionStageSlugs(scope, content, true);
  return unitStages.length > 0 &&
    stageIndex(targetSlug) > stageIndex(unitStages[unitStages.length - 1]) &&
    unitMajorConstructionStageSlugs(scope, content).length > 0;
}

// The state a jump to `targetSlug` leaves: the stages it skips (forward) or
// resets (backward: the target and every later stage on the effective plan),
// the target in progress, and Current Stage with its projections on the
// target. `execute` writes it with its STAGE_JUMPED; a reopen from a later
// stage writes it with the Units' own rejections instead.
function movedState(
  content: string,
  targetSlug: string,
  targetStage: StageEntry,
  direction: "forward" | "backward" | "redo",
  scope: string,
  suffixes: Map<string, "EXECUTE" | "SKIP">,
  scopeMapping: { stages: Record<string, string> },
  keepsUnitStages = false,
): {
  content: string;
  stagesSkipped: string[];
  stagesReset: string[];
  currentSlug: string;
  currentStageForPhase: StageEntry | undefined;
  crossesPhaseBoundary: boolean;
  phasesJumpedOver: string[];
  completedCount: number;
  timestamp: string;
} {
  const graph = loadStageGraph();
  const targetIdx = stageIndex(targetSlug);
  const checkboxes = parseCheckboxes(content);

  const checkboxMap = new Map(checkboxes.map((c) => [c.slug, c.state]));

  const stagesSkipped: string[] = [];
  const stagesReset: string[] = [];

  const currentSlug = getField(content, "Current Stage") || "state-init";

  // States that count as "in-flight" (skip on forward jump, reset on backward jump)
  const IN_FLIGHT_STATES: CheckboxState[] = [
    "pending",
    "in-progress",
    "awaiting-approval",
    "revising",
  ];

  if (direction === "forward") {
    // Mark intermediate in-flight stages → [S], leave [x] alone. Gate on the
    // EFFECTIVE plan so a recompose-ADDed stage (grid SKIP, suffix EXECUTE)
    // is marked [S] like any other on-plan stage, and a recompose-SKIPped one
    // is passed over.
    const currentIdx = stageIndex(currentSlug);
    for (let i = currentIdx + 1; i < targetIdx; i++) {
      const slug = graph[i].slug;
      if (effectiveAction(suffixes, scopeMapping, slug) !== "EXECUTE") continue;
      if (keepsUnitStages && isPerUnitStage(graph[i])) continue;
      const state = checkboxMap.get(slug);
      if (state && IN_FLIGHT_STATES.includes(state)) {
        content = setCheckbox(content, slug, "skipped");
        stagesSkipped.push(slug);
      }
    }
    // Also mark the current stage if it's in-flight AND the target is further
    // forward (target !== current). When target === current, direction is "redo"
    // not "forward" — but guard explicitly in case caller mis-specifies.
    const currentNode = graph.find((node) => node.slug === currentSlug);
    if (currentSlug !== targetSlug && !(keepsUnitStages && currentNode && isPerUnitStage(currentNode))) {
      const currentState = checkboxMap.get(currentSlug);
      if (
        currentState &&
        currentState !== "pending" &&
        IN_FLIGHT_STATES.includes(currentState)
      ) {
        content = setCheckbox(content, currentSlug, "skipped");
        stagesSkipped.push(currentSlug);
      }
    }
  } else if (direction === "backward") {
    // Reset target + downstream [x]/[-]/[?]/[R]/[S] → [ ]
    const RESETTABLE: CheckboxState[] = [
      "completed",
      "in-progress",
      "awaiting-approval",
      "revising",
      "skipped",
    ];
    for (let i = targetIdx; i < graph.length; i++) {
      const slug = graph[i].slug;
      const state = checkboxMap.get(slug);
      // Effective plan again: a recompose-ADDed stage's [x] is reset by a
      // backward jump like any on-plan stage (ADD-then-jump consistency).
      if (effectiveAction(suffixes, scopeMapping, slug) !== "EXECUTE") {
        // A stage the plan skips that the work never finished (a scope switch
        // dropped it where the work stood, or after a jump past it) reads not
        // started, as intent creation writes it: adding it back, returning to
        // it or a scope that runs it then finds it ahead. Nothing of it reruns.
        if (state && state !== "completed" && RESETTABLE.includes(state)) {
          content = setCheckbox(content, slug, "pending");
        }
        continue;
      }
      if (state && RESETTABLE.includes(state)) {
        content = setCheckbox(content, slug, "pending");
        stagesReset.push(slug);
      }
    }
  } else {
    content = setCheckbox(content, targetSlug, "pending");
    stagesReset.push(targetSlug);
  }

  // Mark target [-] so state and checkbox agree, writing its row when the
  // record has none (a stage a newer release added).
  content = setCheckbox(withStageProgressRow(content, targetSlug), targetSlug, "in-progress");

  // Detect phase-boundary crossing. Like advance, a forward jump records the
  // phase it leaves as completed; any other crossing only starts the target's
  // phase again (handleExecute).
  const currentStageForPhase = findStageBySlug(currentSlug);
  const crossesPhaseBoundary =
    !!currentStageForPhase && currentStageForPhase.phase !== targetStage.phase;

  // Update state fields. Thread the (post-edit) state content so the Next
  // Stage projection honours suffix overrides + checkboxes - the advance
  // precedent's threading, applied to the jump path.
  const nextAfterTarget = nextInScopeStage(targetSlug, scope, content);
  const timestamp = isoTimestamp();

  content = setField(content, "Lifecycle Phase", targetStage.phase.toUpperCase());
  content = setField(content, "Current Stage", targetSlug);
  // The active Unit's lifecycle mirror describes the step the jump left: its
  // STAGE_JUMPED starts a new attempt, and the next `unit start` writes the
  // mirror again, so a new chat and --status never name the abandoned step.
  for (const field of ["Active Unit", "Unit Stage", "Unit State", "Unit Pause Reason", "Unit Next Action"]) {
    content = removeField(content, field);
  }
  content = setField(content, "Next Stage", nextAfterTarget ? nextAfterTarget.slug : "none");
  content = setField(content, "Active Agent", targetStage.lead_agent);
  content = setField(content, "Status", "Running");
  content = setField(content, "Last Updated", timestamp);
  content = setField(content, "In Progress", targetSlug);
  content = setField(content, "Next Action", `Execute ${targetStage.name}`);

  const completedCount = countCheckboxes(content, "completed");
  content = setField(content, "Completed", String(completedCount));

  // Phase Progress rows track the boundary crossing handleExecute records in
  // the audit. Forward: the source phase's remaining work was force-[S]'d and
  // PHASE_VERIFIED is emitted, so its row reads Verified; any phase jumped
  // over entirely reads Skipped, and each such phase the plan runs is the
  // jump's to record as skipped (phasesJumpedOver; one the plan leaves out
  // already has its row from intent creation). Backward (or a
  // caller-mis-specified redo that crosses a boundary): every phase after the
  // target just had its EXECUTE stages reset to pending above, so those rows
  // return to Pending, leaving zero-EXECUTE phases in their initial Skipped
  // state. Either way the target's phase is now the active one.
  const phasesJumpedOver: string[] = [];
  if (crossesPhaseBoundary && currentStageForPhase) {
    const phaseIdx = (p: string): number =>
      (PHASES as readonly string[]).indexOf(p);
    const runsOnPlan = (p: string): boolean =>
      graph.some(
        (s) =>
          s.phase === p &&
          effectiveAction(suffixes, scopeMapping, s.slug) === "EXECUTE"
      );
    if (direction === "forward") {
      content = setPhaseProgress(content, currentStageForPhase.phase, "Verified");
      for (
        let i = phaseIdx(currentStageForPhase.phase) + 1;
        i < phaseIdx(targetStage.phase);
        i++
      ) {
        content = setPhaseProgress(content, PHASES[i], "Skipped");
        if (runsOnPlan(PHASES[i])) phasesJumpedOver.push(PHASES[i]);
      }
    } else {
      for (let i = phaseIdx(targetStage.phase) + 1; i < PHASES.length; i++) {
        const p = PHASES[i];
        if (runsOnPlan(p)) content = setPhaseProgress(content, p, "Pending");
      }
    }
    content = setPhaseProgress(content, targetStage.phase, "Active");
  }

  const allCheckboxes = parseCheckboxes(content);
  let lastCompleted = "state-init";
  for (let i = targetIdx - 1; i >= 0; i--) {
    const cb = allCheckboxes.find((c) => c.slug === graph[i].slug);
    if (cb && cb.state === "completed") {
      lastCompleted = graph[i].slug;
      break;
    }
  }
  content = setField(content, "Last Completed Stage", lastCompleted);
  return {
    content, stagesSkipped, stagesReset, currentSlug, currentStageForPhase,
    crossesPhaseBoundary, phasesJumpedOver, completedCount, timestamp,
  };
}

// --- Subcommand: execute ---

async function handleExecute(args: string[]): Promise<void> {
  const flags = parseFlags(args);
  const pd = resolveProjectDir(projectDir);
  let content = readStateFile(pd);
  const stateBefore = content;

  const targetSlug = flags.target;
  if (!targetSlug) error("Usage: execute --target <slug> --direction <forward|backward|redo> [--units <unit[,unit...]> [--stages <slug[,slug...]>]] [--scope <scope>]");

  const direction = flags.direction;
  if (
    direction !== "forward" &&
    direction !== "backward" &&
    direction !== "redo"
  ) {
    error(`Invalid direction: ${flags.direction}. Valid: forward, backward, redo`);
  }

  const scope = flags.scope || getField(content, "Scope") || "feature";
  const scopeMapping = loadScopeMapping()[scope];
  if (!scopeMapping) error(`Unknown scope: ${scope}`);
  // The live plan's suffix overrides - execute resolves the same EFFECTIVE
  // plan resolve does (see effectiveAction), so a recomposed stage is
  // reachable and a recompose-SKIPped one refused here too. Same
  // scope-matches-state guard as resolve: a foreign --scope consults the
  // static grid only.
  const suffixes =
    scope === (getField(content, "Scope") || "")
      ? parseStateStageSuffixes(content)
      : new Map<string, "EXECUTE" | "SKIP">();

  const targetStage = findStageBySlug(targetSlug);
  if (!targetStage) error(`Unknown stage: ${targetSlug}`);

  // Scope validation - target must be EXECUTE on the EFFECTIVE plan (mirrors
  // resolve). Without this, an orchestrator bypassing resolve can land the
  // workflow on a stage the plan says should be skipped.
  if (effectiveAction(suffixes, scopeMapping, targetSlug) === "SKIP") {
    error(
      `Stage "${targetSlug}" is skipped for scope "${scope}". Use \`next --stage ${targetSlug}\`, which handles a stage the plan skips.`
    );
  }

  if (flags.units !== undefined) {
    executeUnitsForward(pd, flags, targetStage, direction);
    return;
  }
  // Back to a per-unit step of a solo unit-major walk with a Unit still on its
  // way: never a new attempt for the Units that finished it (#4069).
  if (direction !== "forward" && isPerUnitStage(targetStage)) {
    let refusal: string | null = null;
    try {
      refusal = (await import("./aidlc-orchestrate.ts")).soloJumpBackRefusal(pd, scope, content, targetSlug);
    } catch {
      // The walk could not be read: the jump goes as it always has.
    }
    if (refusal !== null) error(refusal);
  }

  const graph = loadStageGraph();
  const currentSlug = getField(content, "Current Stage") || "state-init";
  // While Construction runs on its own, its loop-back jump lands back inside
  // Construction with nobody at the keyboard, so its row names nobody.
  const theirs = !isAutonomousConstructionDecision(content, targetStage.phase);
  // Where the person was: the active Unit's own step in a unit-at-a-time walk,
  // which Current Stage does not name, or else the step the engine last put to
  // them (a Unit's code plan, say) while it still matches this state.
  const unitStage = getField(content, "Unit Stage")?.trim() ?? "";
  const shownStage = readActiveDirectiveMarker(pd, content)?.stage?.trim() ?? "";
  const cameFrom = graph.some((node) => node.slug === unitStage)
    ? unitStage
    : shownStage !== targetSlug && graph.some((node) => node.slug === shownStage) ? shownStage : currentSlug;
  // Back to a stage the plan added after the work had just passed over it: the
  // person never stood at the stage the work had just entered, and either the
  // add's own line said what changed or an update added it (the person sees it
  // start), so the move says nothing.
  const addedBack = direction === "backward" && addedStagesPassedOver(content, pd).includes(targetSlug);
  // Under team ownership a move past the Unit stages leaves them open while one
  // is still open, as going back before them does, whether or not a team has
  // taken a Unit yet: the Units are the teams', and each still lands into them
  // as it finishes. With every Unit stage done the move is like any other. The
  // teams' claims are fetched first only so the line names who has each Unit.
  const keepsUnitStages = direction === "forward" && keepsTeamUnitStagesOpen(content, scope, targetSlug);
  if (keepsUnitStages) {
    try {
      // This work's claims, by the one quiet fetch the board reads.
      (await import("./aidlc-unit.ts")).refreshHomeClaims(pd, { now: true });
    } catch {
      // The claims as this checkout last saw them.
    }
  }
  // A Construction that runs one unit at a time: what this jump does to each
  // unit, read before the jump writes the state, for the jump's own line.
  // The orchestrator owns the walk; it is loaded only here, so the jump's
  // other commands start without it (a compiled build takes no require() of it).
  let unitSteps: ForwardJumpUnitSteps | null = null;
  let stillOpen: string | null = null;
  // Through the lead's plan (a Home Location) going back after a kept move is an ordinary jump.
  let ordinaryWayBack = false;
  if (direction === "forward") {
    try {
      const { forwardJumpUnitSteps, unitsStillOpenLine } = await import("./aidlc-orchestrate.ts");
      unitSteps = forwardJumpUnitSteps(pd, scope, content, targetSlug);
      if (keepsUnitStages) {
        stillOpen = unitsStillOpenLine(pd);
        ordinaryWayBack = (await import("./aidlc-unit-teams.ts")).homeLocation(content) !== null;
      }
    } catch {
      // The line names the stages instead; the jump never fails for it.
    }
  }
  const moved = movedState(content, targetSlug, targetStage, direction, scope, suffixes, scopeMapping, keepsUnitStages);
  // The Unit approvals the jump leaves with no Code Generation to stand on,
  // read before it writes its rows. A Unit that skipped its code gave none.
  const approvalsLost = direction === "forward" && !constructionCheckpointsApply(moved.content) &&
    [...approvedConstructionUnits(pd, stateBefore)].some((unit) => !unitSkippedItsCode(pd, stateBefore, unit));
  content = moved.content;
  const { stagesSkipped, stagesReset, currentStageForPhase, crossesPhaseBoundary, phasesJumpedOver, completedCount, timestamp } = moved;

  // One content-addressed snapshot is shared by both rows in the jump
  // transition. The companion STAGE_STARTED repeats the SAME authority rather
  // than creating a competing snapshot or clearing the jump boundary.
  const jumpSourceBaseline = sourceBaselineAuditFields(
    pd,
    workspaceBaselineStageSlugs(targetSlug),
  );
  const changedUpstreamArtifacts =
    direction === "backward" ? stageArtifactPaths(pd, targetStage) : [];
  // Under team ownership each Unit's per-Unit work belongs to its claim: going
  // back to a stage before the per-Unit block (the Unit plan changing), or
  // redoing one there, keeps it, and a Unit goes back to work only by its own
  // reopen (`jump reopen --units`). The row says so, as does the move past the
  // block that keeps its stages open (`keepsUnitStages`); stageJumpReaches and
  // hasCurrentTeamUnitActivity (aidlc-state.ts) read it.
  const keepsTeamUnitWork = direction !== "forward" && isTeamUnitOwnership(content) &&
    beforePerUnitBlock(graph, targetSlug);
  const downstreamStages = direction === "backward"
    ? stagesReset
      .filter((slug) => slug !== targetSlug)
      .map((slug) => findStageBySlug(slug))
      .filter((stage): stage is StageEntry => stage !== undefined)
      .filter((stage) => !keepsTeamUnitWork || !isPerUnitStage(stage))
    : [];
  const invalidatedDownstreamArtifacts = [
    ...new Set(
      downstreamStages.flatMap((stage) =>
        existingStageArtifactPaths(pd, stage)
      ),
    ),
  ].sort();
  const invalidatedDownstreamReviews = [
    ...new Set(downstreamStages.flatMap((stage) => stageReviewPaths(pd, stage))),
  ].sort();

  // Atomic audit emissions (audit-first — throws before writeStateFile if any fail)
  try {
    for (const skippedSlug of stagesSkipped) {
      emitAudit(pd, "STAGE_SKIPPED", {
        Stage: skippedSlug,
        Reason: `Skipped by jump to ${targetSlug} (${direction})`,
        "Skip Kind": "jump",
      });
    }

    // Phase boundary events. Only a forward jump completes the phase it
    // leaves (advance's contract) and records each whole phase it passes over
    // as skipped, as the Phase Progress rows say; going back leaves that phase
    // unfinished, so the record only starts the earlier phase again.
    if (crossesPhaseBoundary && currentStageForPhase) {
      if (direction === "forward") {
        emitAudit(pd, "PHASE_COMPLETED", {
          "From phase": currentStageForPhase.phase,
          "To phase": targetStage.phase,
          "Stages completed": String(completedCount),
          Details: "Phase boundary crossed via forward jump",
        });
        emitAudit(pd, "PHASE_VERIFIED", {
          "Phase boundary": `${currentStageForPhase.phase} → ${targetStage.phase}`,
        });
        for (const phase of phasesJumpedOver) {
          emitAudit(pd, "PHASE_SKIPPED", {
            Phase: phase,
            Scope: scope,
            Reason: `Skipped by jump to ${targetSlug} (forward)`,
          });
        }
      }
      emitAudit(pd, "PHASE_STARTED", {
        Phase: targetStage.phase,
        Scope: scope,
      });
    }

    // The jump boundary owns the baseline. Its companion STAGE_STARTED repeats
    // this exact field so stage-major consumers see one stable transition.
    emitAudit(pd, "STAGE_JUMPED", {
      Direction: direction.toUpperCase(),
      Source: currentSlug,
      Target: targetSlug,
      Scope: scope,
      Details: `${direction.toUpperCase()} jump from ${currentSlug} to ${targetSlug} (${targetStage.number}). Scope: ${scope}.`,
      ...(direction === "backward"
        ? {
            "Changed Upstream Artifacts":
              JSON.stringify(changedUpstreamArtifacts),
            "Invalidated Downstream Artifacts":
              JSON.stringify(invalidatedDownstreamArtifacts),
            "Invalidated Downstream Reviews":
              JSON.stringify(invalidatedDownstreamReviews),
          }
        : {}),
      ...(keepsTeamUnitWork || keepsUnitStages ? { "Unit Work": "kept" } : {}),
      ...jumpSourceBaseline,
      ...(theirs ? personGitNameField(pd) : {}),
    });

    // Target enters Active state — emit STAGE_STARTED so audit reflects the
    // stage transition symmetric with advance's STAGE_STARTED emission.
    emitAudit(pd, "STAGE_STARTED", {
      Stage: targetSlug,
      Agent: targetStage.lead_agent,
      ...answerModeStageStartedFields(pd),
      ...jumpSourceBaseline,
    });
  } catch (e) {
    error(`Audit emission failed: ${errorMessage(e)}`);
  }

  writeStateFile(pd, content);
  backInFlight(pd, stateBefore, content);

  // The jump is done, so its line (what it skipped and the way back, or what
  // comes after an owed Reverse Engineering) can never fail it. The line is
  // kept for the next step the agent speaks from; when no chat can hold it, or
  // `next` made this move back to a stage the work owes and hands the step it
  // lands on (JUMP_LINE_TO_CALLER_ENV), it rides the tool's output instead.
  const from = graph.find((node) => node.slug === cameFrom);
  let notice: string | undefined;
  if (direction === "forward") {
    const skipped = graph.filter((node) => stagesSkipped.includes(node.slug));
    // With the teams' claims as refs in this repository, a move that kept the
    // Unit stages names no way back: once a team has taken a Unit, going back
    // reopens only the Units this checkout builds (teamRedoNarrowed). Through
    // the lead's plan going back is an ordinary jump, so the line names it.
    notice = forwardJumpNotice(targetStage, skipped, cameFrom, unitSteps, !keepsUnitStages || ordinaryWayBack, approvalsLost) +
      (stillOpen ? ` ${stillOpen}` : "");
  } else if (direction === "redo" && targetSlug === "reverse-engineering" && from && from.slug !== targetSlug) {
    notice = reverseEngineeringRedoNotice(from);
  } else if (direction === "backward" && from && !addedBack) {
    notice = backwardJumpNotice(targetStage, from);
  }
  if (notice !== undefined && process.env[JUMP_LINE_TO_CALLER_ENV] !== "1") {
    try {
      const session = resolveWorkflowSelection(pd).sessionId;
      // The move forward's line (what it passed over and the way back) is one a
      // hook may show the person itself, under the call that made the move.
      if (session && addPendingPersonLines(pd, session, [notice], { tool: direction === "forward" })) notice = undefined;
    } catch {
      // No chat to hold it: the output carries it.
    }
  }

  console.log(
    JSON.stringify({
      direction,
      target: targetSlug,
      target_phase: targetStage.phase.toUpperCase(),
      ...(notice ? { notice } : {}),
      stages_skipped: stagesSkipped,
      stages_reset: stagesReset,
      state_updated: true,
      audit_appended: true,
      completed_count: completedCount,
      workflow_stopped: false,
      timestamp,
    })
  );
}

// `execute --units`: a forward jump in Construction that runs one unit at a
// time moves only the named Units on (#1411). Each named step is skipped for
// those Units with the state tool's own one-Unit skip, so every other Unit
// keeps its finished work, reviews, Plan Approvals and checkpoint approvals:
// no STAGE_JUMPED, no checkbox the other Units still owe, no Current Stage
// move. The engine names the steps (the ones the walk would stop these Units
// at before the target), and stages_skipped is exactly those steps.
function executeUnitsForward(
  pd: string,
  flags: Record<string, string>,
  targetStage: StageEntry,
  direction: string,
): void {
  const units = flags.units.split(",").map((unit) => unit.trim()).filter(Boolean);
  if (direction !== "forward" || units.length === 0 || !isPerUnitStage(targetStage)) {
    error(
      "execute --units moves Units forward to a per-unit stage: " +
        "--direction forward --units <unit[,unit...]> [--stages <slug[,slug...]>]",
    );
  }
  for (const unit of units) {
    if (!UNIT_NAME_REGEX.test(unit)) error(`Invalid Unit name: ${unit}`);
  }
  const stages = (flags.stages ?? "").split(",").map((slug) => slug.trim()).filter(Boolean);
  for (const slug of stages) {
    const stage = findStageBySlug(slug);
    if (!stage || !isPerUnitStage(stage) || stageIndex(slug) >= stageIndex(targetStage.slug)) {
      error(`Not a per-unit stage before ${targetStage.slug}: ${slug}`);
    }
  }
  for (const slug of stages) {
    for (const unit of units) {
      const run = runStateTool(pd, [
        "skip", slug, "--unit", unit, "--reason", `Skipped by jump to ${targetStage.slug} (${direction})`,
      ]);
      if (!run.ok) error(toolError(run));
    }
  }
  // The active Unit's lifecycle mirror describes the step it left; the next
  // `unit start` writes it again.
  let content = readStateFile(pd);
  if (units.includes(getField(content, "Active Unit")?.trim() ?? "")) {
    for (const field of ["Active Unit", "Unit Stage", "Unit State", "Unit Pause Reason", "Unit Next Action"]) {
      content = removeField(content, field);
    }
  }
  const timestamp = isoTimestamp();
  content = setField(content, "Last Updated", timestamp);
  writeStateFile(pd, content);
  console.log(
    JSON.stringify({
      direction,
      target: targetStage.slug,
      target_phase: targetStage.phase.toUpperCase(),
      units,
      stages_skipped: stages,
      stages_reset: [],
      state_updated: true,
      audit_appended: stages.length > 0,
      completed_count: countCheckboxes(content, "completed"),
      workflow_stopped: false,
      timestamp,
    })
  );
}

// The state tool, run as its own command: it owns the one-Unit skip, and
// accepts it from this process only (the token names this PID). The child is
// the state tool this jump tool ships with, never one an environment variable
// names, because it carries that token.
function runStateTool(pd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const command = isCompiledExecutable()
    ? [process.execPath, "engine", "state", ...args, "--project-dir", pd]
    : [process.execPath, ...bunLaunchFlags(), join(TOOLS_DIR, "aidlc-state.ts"), ...args, "--project-dir", pd];
  const result = spawnSync(command[0], command.slice(1), {
    encoding: "utf-8",
    cwd: pd,
    timeout: DEFAULT_SUBPROCESS_TIMEOUT_MS,
    env: { ...process.env, AIDLC_PROJECT_DIR: pd, AIDLC_STATE_TRANSITION_OWNER: `jump:${process.pid}` },
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

// The message of a tool's `{"error": ...}` envelope, or its raw stderr.
function toolError(run: { stderr: string }): string {
  const raw = run.stderr.trim();
  try {
    const parsed = JSON.parse(raw.split(/\r?\n/).find((line) => line.startsWith("{")) ?? raw) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // Not the envelope: the raw text below.
  }
  return raw || "the state tool failed";
}

// --- Utility ---

function error(msg: string): never {
  const pd = resolveProjectDir(projectDir);
  const command = `aidlc-jump ${process.argv.slice(2).join(" ")}`.trim();
  emitError(pd, "aidlc-jump", command, msg);
}
