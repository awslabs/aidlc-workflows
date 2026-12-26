import { randomUUID } from "node:crypto";
import {
  type AuditShardEvent,
  type StageEntry,
  type WorkflowSelection,
  attemptEventDefinitelyBefore,
  auditBlockField,
  findStageBySlug,
  gateStagesReopened,
  getField,
  isPerUnitStage,
  isTeamUnitOwnership,
  normalizeStageName,
  readAuditShardEvents,
  readIssuedDirectiveMarker,
  resolveProjectFlag,
  reviewArtifactFingerprint,
  runStateContent,
  sortAttemptEvents,
  stageJumpReaches,
  usesStageLevelPerUnitArtifacts,
  workspaceSourceState,
} from "./aidlc-lib.ts";
import { aidlcDispatcherInvocation } from "./aidlc-runtime-paths.ts";

type SubagentStage = Pick<StageEntry, "slug" | "name" | "mode" | "lead_agent" | "for_each">;
const DISPATCH = "Lead Dispatch";
const CHANGED = "Lead Changed Work";
const OUTPUTS = "Dispatch Outputs";
const SOURCE = "Dispatch Source";
const outcomes = new Set(["SUBAGENT_START_FAILED", "SUBAGENT_EMPTY_REPORT", "SUBAGENT_COMPLETED"]);

function floorFor(
  rows: readonly AuditShardEvent[], stage: string, single: boolean, unitMajor: boolean, unit?: string,
): AuditShardEvent | undefined {
  const boundaries = rows.filter((row) => {
    const workflow = auditBlockField(row.block, "Workflow");
    if (single) {
      return workflow === `single-stage:${stage}` &&
        auditBlockField(row.block, "Stage") === stage &&
        (row.event === "STAGE_STARTED" || row.event === "STAGE_COMPLETED");
    }
    if (workflow?.startsWith("single-stage:")) return false;
    const rowUnit = auditBlockField(row.block, "Unit");
    return row.event === "WORKFLOW_STARTED" ||
      (row.event === "STAGE_JUMPED" && stageJumpReaches(row.block, stage)) ||
      (row.event === "GATE_REJECTED" && (rowUnit === null || unit === undefined || rowUnit === unit) &&
        gateStagesReopened(row.block).includes(stage)) ||
      (auditBlockField(row.block, "Stage") === stage &&
        ((row.event === "UNIT_STARTED" && unit !== undefined && rowUnit === unit) ||
          (row.event === "STAGE_STARTED" && !unitMajor) ||
          row.event === "STAGE_COMPLETED" || row.event === "STAGE_SKIPPED"));
  });
  const last = boundaries.at(-1);
  return last && boundaries.every((row) => row === last || attemptEventDefinitelyBefore(row, last)) ? last : undefined;
}

function stageRows(rows: readonly AuditShardEvent[], stage: SubagentStage, single: boolean, state: string | null, unit?: string) {
  const unitMajor = !single && isPerUnitStage(stage) &&
    !usesStageLevelPerUnitArtifacts(getField(state ?? "", "Scope"), state) &&
    (getField(state ?? "", "Construction Iteration")?.trim() === "unit-major" ||
      getField(state ?? "", "Construction Checkpoints") === "enabled");
  const floor = floorFor(rows, stage.slug, single, unitMajor, unit);
  const inAttempt = floor !== undefined && floor.event !== "STAGE_COMPLETED" &&
    floor.event !== "STAGE_SKIPPED";
  const current = inAttempt ? rows.filter((row) =>
    attemptEventDefinitelyBefore(floor, row) &&
    auditBlockField(row.block, "Stage") === stage.slug &&
    (unit === undefined || auditBlockField(row.block, "Unit") === unit) &&
    (single
      ? auditBlockField(row.block, "Workflow") === `single-stage:${stage.slug}`
      : !auditBlockField(row.block, "Workflow")?.startsWith("single-stage:")) &&
    (auditBlockField(row.block, "Agent Type") === stage.lead_agent || row.event === "MODE_FALLBACK"),
  ) : [];
  return { floor: inAttempt ? floor : undefined, current };
}

export function subagentAttemptUnit(pd: string, stage: SubagentStage, state: string | null, single: boolean): string | undefined {
  if (single || !isPerUnitStage(stage) || !isTeamUnitOwnership(state ?? "")) return undefined;
  return readIssuedDirectiveMarker(pd, stage.slug)?.unit;
}

function attemptStage(pd: string, selection: WorkflowSelection, agent: string) {
  const state = runStateContent(pd);
  const marker = readIssuedDirectiveMarker(pd, null);
  const ownsMarker = marker && (!marker.owner_session || marker.owner_session === selection.sessionId);
  const slug = ownsMarker ? marker.stage : normalizeStageName(getField(state ?? "", "Current Stage") ?? "");
  const stage = findStageBySlug(slug);
  if (stage?.mode !== "subagent" || stage.lead_agent !== agent) return null;
  const single = ownsMarker && marker.single === true;
  const unreadable: string[] = [];
  const rows = sortAttemptEvents(readAuditShardEvents(pd, selection.intent ?? undefined, selection.space, unreadable));
  if (unreadable.length > 0) return null;
  const unit = ownsMarker ? marker.unit : undefined;
  const attempt = stageRows(rows, stage, single === true, state, unit);
  if (attempt.floor === undefined) return null;
  const fields: Record<string, string> = { Stage: stage.slug };
  if (single) fields.Workflow = `single-stage:${stage.slug}`;
  if (unit) fields.Unit = unit;
  return { stage, fields, rows, ...attempt, unit };
}

function fingerprints(pd: string, stage: StageEntry, selection: WorkflowSelection, unit?: string) {
  return {
    outputs: reviewArtifactFingerprint(pd, stage, unit, { requireRequiredArtifacts: false }),
    source: workspaceSourceState(pd, selection.intent ?? undefined, selection.space)?.fingerprint ?? null,
  };
}

export function leadDispatchFields(pd: string, selection: WorkflowSelection, agent: string): Record<string, string> {
  const attempt = attemptStage(pd, selection, agent);
  if (!attempt) return {};
  const { outputs, source } = fingerprints(pd, attempt.stage, selection, attempt.unit);
  return {
    ...attempt.fields,
    [DISPATCH]: randomUUID(),
    ...(selection.sessionId ? { "Dispatch Session": selection.sessionId } : {}),
    ...(outputs ? { [OUTPUTS]: outputs } : {}),
    ...(source ? { [SOURCE]: source } : {}),
  };
}

export function leadOutcomeFields(
  pd: string, selection: WorkflowSelection, agent: string, completed: boolean,
): Record<string, string> {
  const attempt = attemptStage(pd, selection, agent);
  if (!attempt) return {};
  const dispatch = attempt.current.findLast((row) => row.event === "SUBAGENT_DISPATCHED" &&
    auditBlockField(row.block, "Dispatch Session") === selection.sessionId);
  const id = dispatch && auditBlockField(dispatch.block, DISPATCH);
  if (!dispatch || !id) return completed ? {} : attempt.fields;
  if (attempt.rows.some((row) => outcomes.has(row.event) && auditBlockField(row.block, DISPATCH) === id)) return {};
  const fields = { ...attempt.fields, [DISPATCH]: id };
  if (!completed) return fields;
  const before = [auditBlockField(dispatch.block, OUTPUTS), auditBlockField(dispatch.block, SOURCE)];
  const { outputs, source } = fingerprints(pd, attempt.stage, selection, auditBlockField(dispatch.block, "Unit") ?? undefined);
  const after = [outputs, source];
  const known = before.map((value, i) => value !== null && after[i] !== null);
  return {
    ...fields,
    [CHANGED]: known.some((value, i) => value && before[i] !== after[i]) ? "yes" : known.every(Boolean) ? "no" : "unknown",
  };
}

export function subagentEvidence(pd: string, stage: SubagentStage, single = false, unit?: string) {
  const unreadable: string[] = [];
  const rows = sortAttemptEvents(readAuditShardEvents(pd, undefined, undefined, unreadable));
  const empty = { proof: false, fallback: undefined, failed: undefined, rows };
  if (unreadable.length > 0) return empty;
  const { current } = stageRows(rows, stage, single, runStateContent(pd), unit);
  const completed = current.filter((row) => row.event === "SUBAGENT_COMPLETED" &&
    auditBlockField(row.block, DISPATCH) !== null &&
    current.some((sent) => sent.event === "SUBAGENT_DISPATCHED" && attemptEventDefinitelyBefore(sent, row) &&
      auditBlockField(sent.block, DISPATCH) === auditBlockField(row.block, DISPATCH)));
  const latest = current.filter((row) => row.event === "SUBAGENT_DISPATCHED" || outcomes.has(row.event)).at(-1);
  const failed = latest && (latest.event === "SUBAGENT_START_FAILED" || latest.event === "SUBAGENT_EMPTY_REPORT" ||
    (completed.includes(latest) && auditBlockField(latest.block, CHANGED) === "no")) ? latest : undefined;
  return {
    proof: completed.some((row) => auditBlockField(row.block, CHANGED) !== "no"),
    fallback: current.findLast((row) => row.event === "MODE_FALLBACK"),
    failed,
    rows,
  };
}

export function subagentEvidenceRefusal(pd: string, stage: SubagentStage, single = false, unit?: string): string | null {
  if (stage.mode !== "subagent" ||
    resolveProjectFlag("AIDLC_DISABLE_ENSEMBLE_EVIDENCE", process.env, pd) === "1") return null;
  const { proof, fallback } = subagentEvidence(pd, stage, single, unit);
  if (proof || fallback) return null;
  const command = aidlcDispatcherInvocation(`log fallback --stage ${stage.slug} --reason '<reason>'${single ? " --single" : ""} --message <id>`);
  return `Cannot present ${stage.name} for approval: there is no record that ${stage.lead_agent} did the work. ` +
    `Dispatch that agent, or ask the person whether to run it here and, if they agree, run \`${command}\`.`;
}

export function subagentFallbackNotice(pd: string, stage: SubagentStage, single = false, unit?: string): string | null {
  if (stage.mode !== "subagent") return null;
  const { fallback } = subagentEvidence(pd, stage, single, unit);
  if (!fallback) return null;
  const reason = auditBlockField(fallback.block, "Reason");
  const agent = stage.lead_agent.replace(/^aidlc-/, "").replace(/-agent$/, "").replaceAll("-", " ");
  return `${stage.name} was done in this chat, not by the ${agent} agent${reason ? `: ${reason.replace(/\.$/, "")}.` : "."}`;
}
