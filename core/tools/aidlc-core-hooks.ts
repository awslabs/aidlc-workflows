// aidlc-core-hooks.ts - the core hooks, as the compiled engine carries them.
//
// Every packaged tree holds the same bytes of these files, so the built-in copy
// is the packaged one, and it shares the engine modules already loaded instead of
// reading some 45 files again from the runtime folder. Keep the specifiers
// literal so `bun build --compile` bundles each hook.
//
// Not here: the statusline, which a project may replace with its own, and
// record-human-turn, which runs only as its own entry.
//
// A file of its own, loaded only by the compiled engine: the guards refuse a
// command that runs a script which imports a hook (runtime-integrity.ts), and
// aidlc.ts of another project is a script a person's command may run.

export const CORE_HOOKS: Readonly<Record<string, () => Promise<{ run?: unknown }>>> = {
  "aidlc-continue-workflow.ts": () => import("../hooks/aidlc-continue-workflow.ts"),
  "aidlc-deliver-stage-rules.ts": () => import("../hooks/aidlc-deliver-stage-rules.ts"),
  "aidlc-fold-usage.ts": () => import("../hooks/aidlc-fold-usage.ts"),
  "aidlc-log-subagent.ts": () => import("../hooks/aidlc-log-subagent.ts"),
  "aidlc-plan-approval-guard.ts": () => import("../hooks/aidlc-plan-approval-guard.ts"),
  "aidlc-rebuild-stage-graph.ts": () => import("../hooks/aidlc-rebuild-stage-graph.ts"),
  "aidlc-review-freeze.ts": () => import("../hooks/aidlc-review-freeze.ts"),
  "aidlc-reviewer-scope.ts": () => import("../hooks/aidlc-reviewer-scope.ts"),
  "aidlc-run-sensors.ts": () => import("../hooks/aidlc-run-sensors.ts"),
  "aidlc-session-end.ts": () => import("../hooks/aidlc-session-end.ts"),
  "aidlc-session-start.ts": () => import("../hooks/aidlc-session-start.ts"),
  "aidlc-state-transition-guard.ts": () => import("../hooks/aidlc-state-transition-guard.ts"),
  "aidlc-sync-workflow-state.ts": () => import("../hooks/aidlc-sync-workflow-state.ts"),
  "aidlc-validate-state.ts": () => import("../hooks/aidlc-validate-state.ts"),
  "aidlc-write-audit-log.ts": () => import("../hooks/aidlc-write-audit-log.ts"),
};
