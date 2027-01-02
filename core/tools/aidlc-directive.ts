// Directive schema — the frozen engine↔conductor interface. The engine
// (aidlc-orchestrate.ts) answers "what's next?" with exactly one typed
// `Directive`; the conductor reads its `kind` and does the one move it names.
// This module defines the discriminated union over the 11 kinds the engine can
// emit, plus a runtime validator. Sibling of aidlc-stage-schema.ts and
// aidlc-sensor-schema.ts — same tool-boundary discipline: a refused or
// malformed directive is a clear signal, not a silent miss.
//
// Pure contract: no emit, no consume, reads/writes NO state, no I/O. The engine
// constructs directives and validates them before printing; the conductor
// parses and validates them on receipt. This file is the single shared
// definition both sides import, so the wire shape cannot drift between them.
//
// A directive names a `kind` and carries EXACTLY the fields that kind needs.
// `validateDirective` mirrors aidlc-stage-schema.ts: a ValidationResult union,
// per-field presence/type checks collected into an errors[] array, and
// unknown-key rejection per kind. The shape guard reuses isPlainObject from
// aidlc-lib.ts.

import {
  CEREMONY_FIELDS,
  CEREMONY_KEYS,
  CEREMONY_SETTINGS,
  type CeremonyPolicy,
  GUARD_REMEDY_OPS,
  type GuardRemedy,
  isPlainObject,
  shellArg,
  type StageAnswerMode,
  verificationCommandRecovery,
} from "./aidlc-lib.ts";
import {
  guardOperationMatchesCommand,
  guardOperationMatchesRemedy,
  isGuardRecoveryOperation,
} from "./aidlc-guard-operation.ts";
import {
  aidlcToolInvocation,
  quoteCommandArgument,
  readsAlikeInDoubleQuotes,
  runtimeProjectDir,
} from "./aidlc-runtime-paths.ts";
import { briefHandedByTool } from "./aidlc-testing-posture.ts";
import { offerStep } from "./aidlc-source-words.ts";
import { ANSWER_MODE_LABELS, CHOOSE_FOR_ME_SOME_LINE, CHOOSE_FOR_ME_STAGE_LINE } from "./aidlc-answer-mode.ts";

// --- Public types ---

// The classify-round-trip sentinel (per the engine design). Most
// `gate` values are deterministic — the scope's stage map says whether a stage
// gates — and the engine emits a plain boolean. ONE case is irreducibly
// knowledge: the first Construction Bolt's gate depends on the walking-skeleton
// STANCE, which an LLM resolves by reading a team's free-form `## Walking
// Skeleton` practices prose (no parser turns free English into a stance). The
// engine cannot decide it without smuggling an LLM into routing, so it DEFERS:
// it emits `gate: "unresolved"` for that one stage (and for team work whose own
// answer is still to be read, on the stage the work is on), the conductor settles
// it (the person's own word for this work, else the prose) and feeds the stance
// back via `aidlc-orchestrate report
// --skeleton-stance`, and the NEXT `next` emits the now-determined boolean gate.
// The engine still owns the transition — only a typed stance ever crosses back
// in. Every OTHER run-stage carries a boolean gate; the sentinel is exclusively
// the skeleton case.
export const GATE_UNRESOLVED = "unresolved" as const;
export type GateValue = boolean | typeof GATE_UNRESOLVED;

// narration: the OPTIONAL spoken line for a directive, authored by the engine
// and relayed by the conductor. It is a presentation field: it carries no
// routing meaning, every kind may omit it, and dropping it changes nothing
// about what the framework does.
//
// WHY THE ENGINE AUTHORS IT: the engine already knows, deterministically, which
// stage this is, what scope resolved, what it just decided, and what comes
// next. The conductor does not need to infer any of that to describe it, and
// when it does infer it, it describes the mechanism it can see (the tool call,
// the directive kind, the routing) rather than the user's project. Authoring the
// sentence where the facts live makes the spoken line deterministic too, and
// leaves the conductor a relay instead of an improviser - the same move the
// framework already made for rule delivery, where prose compliance failed and
// deterministic injection replaced it.
//
// This field is legal on EVERY kind (see NARRATION_FIELD in the allowed-key
// sets) so a new emission point can carry a line without a schema change. Keep
// values to one sentence, two at most: a load-steering directive's rule payload
// is chunked against DIRECTIVE_MAX_BYTES with limited headroom, so narration is
// never the thing that pushes a directive over transport budget.
export type NarrationField = string;

export const VALID_PROTOCOL_MODULES = [
  "reviewer",
  "ensemble",
  "construction",
  // The per-Unit walk, the autonomy choice and Grouped Plan Approval, named on
  // the Construction steps of work with Units.
  "units",
  "swarm",
  "learnings",
  // The Construction and ensemble branches a step can take, each named only
  // on the steps that take it: a checkpoint, the Build-and-Test loop-back, a
  // wave, and dispatched support agents.
  "checkpoint",
  "loopback",
  "wave",
  "collaborators",
  // The review's per-Unit rules, and its repair loop, re-dispatch context and
  // stale-receipt recovery, each named on the reviews that need them.
  "reviewer-unit",
  "reviewer-repair",
  // The summary confirmation and the sensor rules, named while their ceremony is on.
  "summary",
  "sensors",
] as const;
export type ProtocolModule = (typeof VALID_PROTOCOL_MODULES)[number];

// The 11 kinds, keyed on the `kind` discriminator.
export type DirectiveKind =
  | "load-steering"
  | "run-stage"
  | "dispatch-subagent"
  | "invoke-swarm"
  | "present-gate"
  | "ask"
  | "print"
  | "error"
  | "done"
  | "parked"
  | "notice";

// load-steering - one bounded part of the active stage's deterministic rule
// bundle, emitted ONLY when the rules and the run-stage directive together do
// not fit one directive (a bundle a team's memory files pushed past the
// transport cap). The conductor applies rules_content in order and immediately
// runs the ready `next` command, which carries the 8-character `receipt` for
// this part; the final continuation emits the run-stage directive. Chunking is
// an engine transport detail and is not surfaced as conversational progress.
//
// Field order is load-bearing: `receipt` and `next` precede the large
// rules_content payload so a host that truncates long tool output can never
// discard the cursor.
export interface LoadSteeringDirective {
  kind: "load-steering";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  stage: string;
  bundle: string;
  part: number;
  parts: number;
  /** 8-character proof of receipt for THIS part; echoed back via `continue`. */
  receipt: string;
  /** The exact command that fetches the next part (or the run-stage). */
  next: string;
  /**
   * The conductor persona, on part one only, when the workflow's first run-stage
   * would not fit the host's limit with it (see the run-stage field).
   */
  conductor_persona?: string;
  /**
   * The run-stage these parts lead to still offers the Construction autonomy
   * choice (its `construction_policy.offer_autonomy`): the turn may be waiting
   * on the person's answer at any part, not only at the run-stage. The
   * question itself stays the run-stage's (construction_policy_note).
   */
  offer_autonomy?: true;
  rules_content: Array<{ path: string; text: string }>;
}

export type WaveReviewState =
  | "outstanding"
  | "retry-required"
  | "repair-required"
  | "recovery-required"
  | "escalation-required"
  | "READY"
  | "NOT-READY"
  | "not-required";

// One engine-resolved unit in an optional stage-major batch wave. Every path
// is resolved independently from this unit's kind against the same healed DAG
// snapshot. The parent run-stage retains stage-level steering, context, and
// memory; the entry carries only the unit-local execution surface.
export interface RunStageWaveEntry {
  unit: string;
  unit_kind: string | null;
  build_required: boolean;
  completion_required: boolean;
  review_state: WaveReviewState;
  review_iteration: number | null;
  unit_memory_path: string;
  consumes: string[];
  consumes_absent: Array<{ path: string; expected: boolean }>;
  produces: string[];
  required_produces: string[];
  // The Unit's questions file, answered in the chat before the wave: the
  // builder writes from it and asks nothing (the stage file's ARTIFACT-ONLY mode).
  questions_file?: string;
}

export interface RunStageWave {
  // Design uses one logical wave across implementation batches, so every prefix has index 0.
  batch_index: number;
  entries: RunStageWaveEntry[];
}

export interface RunStagePipeline {
  links: string[];
  completed: string[];
  // Past PIPELINE_REPOS_NAMED repos, `completed` names the first ones and this
  // counts the other repos with links on record; `record` still names what is owed.
  completed_other_repos?: number;
  // The links this attempt still owes, in order, each with the exact command
  // that records it once its agent returns.
  record: Array<{ link: string; repo?: string; command: string }>;
}

export interface LegacyPlanApprovalChoices {
  approve: string;
  request_changes: string;
}

// Where a Code Generation target stands with Plan Approval, carried on the
// code-generation run-stage (one target) and invoke-swarm (a group) the engine
// emits. The engine asks for Plan Approval itself (a `plan-approval` ask), so a
// run-stage only ever says whether to plan or to build:
//   plan     write or finish the plan and test instructions, then run next
//   revise   the person asked for changes: revise, then run next
//   repair   fix what `note` names (a Testing Contract block an edit broke), then run next
//   approved the plan is approved (or may keep building): build it
export type CodeGenerationPlanStatus = "plan" | "revise" | "repair" | "approved";
export const CODE_GENERATION_PLAN_STATUSES = ["plan", "revise", "repair", "approved"] as const;

export interface CodeGenerationPlanUnitState {
  unit: string;
  status: Exclude<CodeGenerationPlanStatus, "approved">;
  note?: string;
  feedback?: string;
}

export interface CodeGenerationPlanApprovalState {
  status: CodeGenerationPlanStatus;
  /** One sentence to act on: a defect to fix, or what the person said. */
  note?: string;
  /** The person's own words for what should change, verbatim. */
  feedback?: string;
  /** invoke-swarm: the Units still being planned, each with its own state. */
  units?: CodeGenerationPlanUnitState[];
  /** Plan approval is off: build without asking. `notice` is the one line to show the person first. */
  skipped?: true;
  notice?: string;
  /** An isolated run's own `next`, which the plan step names in place of the workflow's. */
  next?: string;
}

// The engine's Plan Approval question for one target, or for several Units
// whose plans are ready together.
export interface PlanApprovalAskTargetView {
  /** null for the zero-Unit stage-level plan. */
  unit: string | null;
  plan_path: string;
  instructions_path: string;
  questions_path: string;
  /** A few lines the person can decide from: what gets built, which files, the tests. */
  summary: string[];
}

export interface PlanApprovalAskContent {
  targets: PlanApprovalAskTargetView[];
  /** In order: approve, request changes, edit the files. */
  choices: string[];
  /** The person said they will edit the files and has not said done yet. */
  editing: boolean;
  /** One sentence to say with the question (a repair made, or why nothing was recorded). */
  note?: string;
  /** An isolated run's own `next`, which the question names after the answer in place of the workflow's. */
  next?: string;
}

// run-stage — load the resolved rules, load lead + support agents, load
// `consumes` artifacts, run the stage body, write `produces`, keep memory.md. Routing fields (lead_agent,
// support_agents, mode, gate, sensors_applicable, rules_in_context, stage_file)
// are read straight off the compiled stage-graph.json node; consumes/produces
// carry RESOLVED aidlc-docs/... paths (the engine resolves vocabulary names →
// paths at emit time; the conductor never re-derives them).
export interface RunStageDirective {
  kind: "run-stage";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  stage: string;
  phase: string;
  lead_agent: string;
  support_agents: string[];
  mode: "inline" | "subagent" | "pipeline" | "mob" | "agent-team";
  // Pipeline recovery surface. links is the declared lead→support chain;
  // completed contains current-attempt receipts (repo-qualified as
  // `<repo>:<agent>` whenever the intent records repository identity).
  pipeline?: RunStagePipeline;
  // single marks an isolated stage-runner invocation. The conductor branches
  // on this before gate handling, reports with `report --single`, and treats
  // the returned `done` as terminal.
  single?: boolean;
  // The depth and test strategy the stage works to: on a workflow step the
  // workflow's own; on an isolated run only the ones typed with it, recorded
  // on its start (the run never changes the workflow's). Absent when none.
  depth?: string;
  test_strategy?: string;
  // Exact persona + knowledge files the conductor must read for work it owns
  // inline: the supports' personas on inline stages, then the knowledge of the
  // lead and of every agent the chat works as (the lead alone on a mob, whose
  // supports are dispatched), and empty on fully-dispatched subagent/pipeline
  // topologies. The lead's own persona is listed only when it does not ride in
  // lead_persona. Carrying paths makes loading observable in traces.
  inline_context_paths: string[];
  // The lead's persona, the file the list would have named and its text, on a
  // step whose body the chat works as the lead: the agent takes it on with
  // nothing to read first, so no read order can put the work ahead of it.
  // Absent on a dispatched stage, on a step whose body does not run, and when
  // it would not fit beside the step (the file is then listed first instead).
  lead_persona?: { path: string; text: string };
  // How many of the last inline_context_paths entries (the shipped methodology)
  // wait until the stage has checked that it applies; the files before them
  // come first. Absent when the whole list comes first.
  inline_context_after_check?: number;
  // Non-fatal problems discovered while building the path-loaded persona /
  // knowledge roster. The conductor shows these actionable warnings and
  // continues with the readable context; rule-delivery failures are blocking
  // error directives instead.
  context_warnings?: string[];
  // What the person replied since the stage started that no decision has used
  // yet (a chat may have ended before the agent wrote or logged it), in order,
  // the stage's questions and answers on record, each in order and unpaired,
  // and what the agent does with it. Present only while the stage's questions
  // file still has a blank answer. A history too long for the step comes
  // without its oldest entries, and the note says so (fitKeptReplies).
  kept_replies?: { questions: string[]; answers: string[]; replies: string[]; note: string };
  // What the person said when they stopped the work at this stage (the park
  // row keeps their words), and what the agent does with it. Present on the
  // step that resumes there, until a row of the stage says the agent acted.
  parked_reply?: { words: string; note: string };
  // gate is a boolean for every deterministic case; the string sentinel
  // GATE_UNRESOLVED ("unresolved") appears ONLY for the walking-skeleton stance
  // (the first Construction Bolt's gate, or team work's unread answer), which the
  // conductor resolves via report (the
  // classify round-trip — see GATE_UNRESOLVED above).
  gate: GateValue;
  // Beside an unresolved gate, a verification command awaiting approval, or a
  // Unit's step with no gate of its own: the agent's next move without a skill.
  gate_note?: string;
  // protocolNote(): the protocol files this step runs by, for a chat with no skill.
  protocol_note?: string;
  // The branches the skill rows used to make on a field, made here and handed
  // over as one instruction each (withAgentNotes); none names a field.
  // answerModeNote(): ask the mode question once, or say the reused choice.
  answer_mode_note?: string;
  // contextNote(): what to read first, in order, then the stage file and inputs.
  context_note?: string;
  // inputsNote(): a declared input whose producer ran and left no file.
  inputs_note?: string;
  // planNote(): plan, revise, repair or build, from plan_approval.status.
  plan_note?: string;
  // otherWorkNote(): on a stage that builds in the workspace, the files another
  // open piece of work in this folder claims, to leave as they are.
  other_work_note?: string;
  // broughtFilesNote() (aidlc-brought-files.ts): on a Code Generation step, the
  // files the project held when the work started, to leave as they are.
  brought_files_note?: string;
  // briefNote(): the lines every agent brief carries on a dispatched topology.
  brief_note?: string;
  // ceremonyNote(): the summary confirmation, confirm when on, skip when off.
  ceremony_note?: string;
  // Present only for team-owned unit-major approval beats. The stage body is
  // already settled; the conductor opens/reports this unit gate with --unit.
  unit_gate?: "per-stage" | "unit-end";
  construction_policy?: {
    iteration: "unit-major" | "stage-major";
    execution: "serial" | "swarm";
    autonomy: "unset" | "gated" | "autonomous";
    offer_autonomy: boolean;
    human_completion_required: boolean;
    completion_only: boolean;
  };
  /**
   * AUTONOMY_CHOICE, only on a step whose `construction_policy.offer_autonomy`
   * is true: the one question to put to the person, and the setter that records
   * their answer.
   */
  construction_policy_note?: string;
  construction_checkpoint?: {
    kind: "unit" | "skeleton";
    unit: string;
    stages: string[];
    fingerprint: string;
    ready: boolean;
    verified: boolean;
    approved: boolean;
    human_required: boolean;
    errors: string[];
    proof_path: string;
    verification_command: string | null;
    command_authorized: boolean;
    // Only the Unit's reviewed code changed since its review: run this review
    // request now, without asking, then verify again. With `unfinished`, the
    // Unit's own review has not finished instead: no verdict yet, or
    // NOT-READY with a pass left (repaired first). With `first`, it was never
    // asked for in this run of the Unit's work: this is that run's first request.
    rereview?: {
      stage: string; reviewer: string; iteration: number; command: string;
      unfinished?: "no-verdict" | "not-ready"; first?: true;
    };
    // The current review re-checked that changed code or those documents; the
    // person gets one approval question that says so.
    rechecked?: { verdict: string; approved_before: boolean; changed: "code" | "documents" };
    // These stages' reviews did not finish. With `approved_in_words` the
    // person's "approve it as it is" is the approval and nothing is asked;
    // otherwise `question` is the one approval question.
    review_not_finished?: { stages: string[]; question?: string; approved_in_words?: true };
  };
  swarm_checkpoint?: {
    batch: number;
    units: string[];
    fingerprint: string;
    ready: boolean;
    approved: boolean;
    human_required: boolean;
    errors: string[];
  };
  // The person's answer to the artifact re-use question for this Unit's step,
  // recorded by the engine when they asked to redo it on re-entry: the
  // conductor redoes the step without asking it again (#1411).
  artifact_reuse?: {
    decision: "redo";
    unit: string;
  };
  // This stage's questions file already holds the person's answers (a resume,
  // a new chat): the conductor keeps it and carries on from where the answers
  // stop, never creating it again or asking them again (#1873).
  questions_answered?: {
    path: string;
  };
  memory_path: string;
  // consumes carries only the declared inputs that EXIST on disk at emit time;
  // declared inputs whose file is absent move to consumes_absent so the
  // conductor is never pointed at a path that cannot be read.
  consumes: string[];
  produces: string[];
  // Beside a code knowledge base path written once with REPO_PLACEHOLDER (a
  // work recording several repos): which repos the token stands for.
  repos_note?: string;
  // Beside an input path a stage that runs once is handed with {unit-name} in
  // it: which Units the token stands for.
  units_note?: string;
  // The size of what this work covers and about how long each repository takes,
  // said once before a large analysis starts (estimate_note says how).
  repo_facts?: RepoFacts;
  estimate_note?: string;
  // Exact active-space rule paths represented by the delivered rule bundle. On
  // dispatched topologies the conductor passes the already-loaded rule text to
  // every agent brief.
  rules_in_context: string[];
  // The rule bundle itself, present whenever it fits in the same directive
  // (every shipped stage does). Absent only when the bundle arrived through a
  // preceding load-steering sequence.
  rules_content?: Array<{ path: string; text: string }>;
  // The digest of this step's bundle when the chat already holds it, unchanged
  // (the host's own copy of the memory files, or what this Codex thread was
  // handed; see aidlc-rules-held.ts). Instead of rules_content when the chat
  // holds every file; beside it, or after the load-steering parts, when the
  // step still carries the files the chat does not hold as they are now.
  rules_held?: string;
  // Beside rules_held: one sentence telling the agent where those rules are,
  // and which files this step carries, so the step applies them with no skill
  // loaded.
  rules_held_note?: string;
  // Presentation projection only: detailed fire policy remains on stage-graph.
  sensors_applicable: string[];
  // Engine-resolved ceremony switches apply equally to inline and dispatched work.
  ceremony: CeremonyPolicy;
  // How this stage's questions are answered (stage-protocol.md section 3, Step 2): ask
  // the mode question, or use `mode` and show `notice` without asking.
  answer_mode?: StageAnswerMode;
  stage_file: string;
  // Kiro IDE 0.12 has no chat/session id. The engine emits this one-time
  // capability only to the `next`/`continue` caller that owns legacy planning;
  // runtime authority stores hashes, never these plaintext labels.
  legacy_plan_approval_choices?: LegacyPlanApprovalChoices;
  // Code Generation only: plan or build (see CodeGenerationPlanApprovalState).
  plan_approval?: CodeGenerationPlanApprovalState;
  // reviewer — the agent to invoke as a separate sub-agent for quality review
  // after the stage body completes. Absent (undefined) when no review step is
  // configured for this stage. See stage-protocol-reviewer.md §12a.
  reviewer?: string;
  // Required Markdown output that owns the appended reviewer section.
  review_artifact?: string;
  // reviewer_max_iterations — how many review cycles before escalating to the
  // human. Default 2 when reviewer is present. Absent when no reviewer.
  reviewer_max_iterations?: number;
  // review_class — how the §12a review runs, RESOLVED by the engine (stage
  // declaration lowered by the scope's review_cap and any per-run Review
  // Override): "adversarial" = refute + fix loop up to the cap; "advisory" =
  // one pass, findings quoted verbatim at the approval gate, no fix loop
  // (reviewer_max_iterations is 1). A "none" resolution never reaches the
  // conductor - the engine omits the whole reviewer block instead. Absent
  // when reviewer is absent.
  review_class?: "adversarial" | "advisory";
  // protocol_modules — optional deterministic hints naming conditional
  // protocol files the conductor reads before the stage body. The prose
  // triggers remain the compatibility fallback when this field is absent.
  protocol_modules?: ProtocolModule[];
  // Re-present an open approval gate. Body and review are settled; do not rerun
  // the stage or edit its outputs. Team gates retain their unit_gate routing.
  gate_only?: true;
  // The open gate shown again carries the same count as the reply that opened
  // it (PrintDirective.revision_cycle and accept_as_is).
  revision_cycle?: number;
  accept_as_is?: "offered" | "next-revision";
  /** The open gate shown again: its question's id on the record. */
  question_id?: string;
  /** Exact remaining Unit record commands; the stage body is already written. */
  unit_record_step?: string;
  // Every Unit this per-Unit stage covers was built in the current attempt, so
  // the beat presents the stage gate with nothing left to plan or build. Set by
  // the engine only; the conductor handles the beat as before.
  build_settled?: true;
  // A Unit's questions before the stage's wave builds it: the step asks them and
  // confirms the summary, and writes none of the stage's documents (the stage
  // file's QUESTION-ONLY mode). Set by the engine only.
  questions_only?: true;
  // The per-Unit stages one late approval covers (unit-major, Unit checkpoints
  // off), in order with display names, the Units, and the engine's question.
  // Set by the engine only; the first stage is `stage`.
  approve_together?: {
    stages: { slug: string; name: string }[];
    units: string[];
    prompt: string;
  };
  // Gate-only re-entry after every autonomous swarm Unit and reviewer receipt
  // converged. Present only as literal true; the conductor must not rerun the
  // stage body or reviewer.
  swarm_settled?: true;
  // conductor_persona — set ONLY on the first run-stage of a workflow (decision
  // D-E, SPIKE 6). The engine reads `.claude/aidlc-common/conductor.md` and bakes
  // its contents here so the conductor receives its execution-quality charter
  // in-context, with no skill referencing that file by path. Absent on every
  // later directive (the persona persists in the session once delivered).
  conductor_persona?: string;
  // next_stage: the display name of the in-scope stage that FOLLOWS this one,
  // resolved by the engine so the approval gate's Approve option can read
  // "Continue to <next_stage>" verbatim. null = this is the final in-scope
  // stage (the conductor renders "Complete workflow" instead). Optional: absent
  // and null both carry no next-stage name. The conductor renders this value
  // verbatim and NEVER infers the next stage itself (issue: the placeholder used
  // to render as a guessed "Code Generation" regardless of the real target).
  next_stage?: string | null;
  // unit: present ONLY on a per-unit Construction directive (for_each:
  // unit-of-work) that the engine resolved to a CONCRETE Unit of Work; absent
  // otherwise, and absent when the engine fell back to the {unit-name}
  // placeholder (no compiled unit DAG). It is informational for the conductor
  // (the produces/consumes/memory paths already carry the unit segment) AND a
  // marker that this run-stage is ONE iteration of N: the engine drives the
  // per-unit loop, re-emitting the next uncovered unit on each `next` and
  // suppressing the gate (gate:false) on EVERY not-yet-covered unit. The stage's
  // real gate is presented only once, on the re-entry after the last unit's
  // artifacts and review receipts settle, so the conductor must complete a
  // gate:false unit and re-run `next` rather than approve it. See
  // aidlc-orchestrate.ts emitPerUnitRunStage.
  unit?: string;
  // wave: optional stage-major parallelization surface for the four inline
  // per-unit design stages. Entries come from one healed Bolt-DAG snapshot and
  // are complete per-unit execution records. build_required/review_state make
  // crash recovery deterministic: Units with complete artifacts can finish
  // review while sibling builds wait. The gate waits for all applicable Units. Absent on unit-major iteration, code-generation,
  // and the no-DAG degrade path.
  wave?: RunStageWave;
  // consumes_absent: REQUIRED declared inputs whose resolved file does NOT
  // exist on disk at emit time, each annotated with why. `expected: true` =
  // the producing stage is not on this work's plan or every on-path
  // producer has audit provenance for a conditional runtime skip (absence is
  // by design; substitute available context, do not invent the artifact).
  // `expected: false` = an on-path producer was not skipped but the file is
  // still missing, including a stage marked [S] by a forward jump, so this is
  // a real gap worth surfacing per stage-protocol-recovery.
  // Optional (`required: false`) consumes never appear here — missing means
  // dropped, not flagged. Omitted entirely when nothing qualifies, and on
  // the ctx-less emit path (no projectDir to check against). Paths with an
  // unresolved {unit-name} placeholder are never listed here: existence is
  // unknowable, or, for a stage that runs once, one that no Unit has is left
  // out of `consumes` and not told as absent.
  consumes_absent?: Array<{ path: string; expected: boolean }>;
}

// dispatch-subagent — same as run-stage, but the stage runs via a Task call to
// a named worker (e.g. code-generation, reverse-engineering). Carries every
// run-stage field PLUS `worker` (the named worker the conductor Tasks).
export interface DispatchSubagentDirective {
  kind: "dispatch-subagent";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  stage: string;
  phase: string;
  lead_agent: string;
  support_agents: string[];
  mode: "inline" | "subagent" | "pipeline" | "mob" | "agent-team";
  inline_context_paths: string[];
  context_warnings?: string[];
  gate: GateValue;
  memory_path: string;
  consumes: string[];
  produces: string[];
  rules_in_context: string[];
  // Presentation projection only: detailed fire policy remains on stage-graph.
  sensors_applicable: string[];
  ceremony: CeremonyPolicy;
  answer_mode?: StageAnswerMode;
  stage_file: string;
  worker: string;
  conductor_persona?: string;
  next_stage?: string | null;
  consumes_absent?: Array<{ path: string; expected: boolean }>;
}

// invoke-swarm — fan out N parallel workers across N worktrees for a build
// batch; converge each on a signal. `units` is the build batch to fan out.
//
// The reviewer fields make the post-convergence verifier explicit. They remain
// optional for compatibility with older/custom emitters, but the shipped engine
// includes them whenever the swarm stage declares a reviewer.
export interface InvokeSwarmDirective {
  kind: "invoke-swarm";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  units: string[];
  batch?: number;
  resume_existing?: true;
  stage?: string;
  stage_file?: string;
  reviewer?: string;
  review_artifact?: string;
  reviewer_max_iterations?: number;
  // review_class — the stage's DECLARED class, carried for observability.
  // Swarm reviews are exempt from scope caps and run overrides (the reviewer
  // is the only pre-merge verification inside a Bolt), so unlike run-stage
  // this is not a resolved value.
  review_class?: "adversarial" | "advisory";
  protocol_modules?: ProtocolModule[];
  // repo — OPTIONAL. The sibling repo NAME this batch targets, present only when
  // the engine can resolve it deterministically: the intent records exactly one
  // repo (the lone sibling). Absent for a legacy/single-projectDir intent (no
  // recorded repos — the conductor's `prepare` runs without --repo, today's
  // behaviour) AND for a multi-repo intent (>1 recorded repos — the engine cannot
  // autonomously disambiguate which sibling a batch targets; that is the
  // conductor's knowledge call, so it supplies --repo from the intent's recorded
  // set). When present, the conductor passes it straight through as `prepare --repo`.
  repo?: string;
  legacy_plan_approval_choices?: LegacyPlanApprovalChoices;
  // Code Generation only: plan the listed Units, or build the batch.
  plan_approval?: CodeGenerationPlanApprovalState;
  // Whether the intent's Construction Verification Command is authorized now
  // (authorizedVerificationCommand). Kiro's swarm binding reads it to ask for
  // the command before the workers start rather than between the workers and
  // their reviewers. A scheduling fact only: check and finalize still verify
  // the authorization.
  verification_command_authorized?: boolean;
}

// present-gate — run the stage-protocol §13 learnings ritual, then render the
// approval gate. The conductor surfaces judgement to the human here.
export interface PresentGateDirective {
  kind: "present-gate";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  stage: string;
  phase: string;
  memory_path: string;
}

// ask - render a specific structured question. Every ask names its response
// route, and engine-routed asks carry the exact command or command template the
// conductor follows after the human answers.
interface AskDirectiveBase {
  kind: "ask";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  question: string;
  /** The question's id on the record (QUESTION_ASKED). */
  question_id?: string;
  /** QUESTION_NOTE, on every ask that waits for the person. */
  question_note?: string;
  /**
   * The request named a document in the project: how to add it to the knowledge
   * base and read it from there. Absent when the request names none.
   */
  document_note?: string;
  /**
   * The question as a harness that shows prose renders it: the prompt, the
   * numbered choices, Other, and the reply hint (numberedProseQuestion). The
   * engine owns the numbers a reply is read against. Absent only on a question
   * that is the agent's own work.
   */
  numbered_prose_question?: string;
  /** The answers as the person sees them, in the numbered order, each with the command that answers the question. */
  choices?: AskChoice[];
}

/** One plan the person can name instead: its complete command, and its stage count as the person sees it ("15 stages", the stages after Initialization). */
export interface ScopeCommandRow {
  scope: string;
  command: string;
  stages?: string;
}

export interface ScopeConfirmAskDirective extends AskDirectiveBase {
  ask_type: "scope-confirm";
  response_route: "next";
  proposed_scope: string;
  confirm_command: string;
  compose_command: string;
  scope_commands: ScopeCommandRow[];
  /** The offer's answers as the person sees them, in the question's order: go ahead, use a different plan, tailor one. */
  choices: AskChoice[];
}

export interface ComposeOfferAskDirective extends AskDirectiveBase {
  ask_type: "compose-offer";
  response_route: "next";
  compose_command: string;
  scope_commands: ScopeCommandRow[];
}

export interface IntentPickAskDirective extends AskDirectiveBase {
  ask_type: "intent-pick";
  response_route: "next";
  available_intents: string[];
  select_commands: Array<{ selector: string; command: string }>;
}

export interface UnitPausedAskDirective extends AskDirectiveBase {
  ask_type: "unit-paused";
  response_route: "command";
  stage: string;
  unit: string;
  resume_command: string;
}

// A folder set up as a new project now holds code: the person says which it
// is. Each answer is one complete command; either records the type as theirs.
export interface ProjectTypeAskDirective extends AskDirectiveBase {
  ask_type: "project-type";
  response_route: "command";
  existing_code_command: string;
  new_project_command: string;
}

// As Inception ends, a plan of two or more Units: who builds them, this
// session, or each left open for a person or a team to take. Each choice is one complete
// command that records the answer.
export interface ConstructionStaffingAskDirective extends AskDirectiveBase {
  ask_type: "construction-staffing";
  response_route: "command";
  choices: AskChoice[];
}

// Before Reverse Engineering reads a large set of repos the person never named:
// all of them, or only some. "Read all" is one complete command; for "Only
// some" the agent runs `intent set-repos` with the names the person gives.
export interface RepoScopeAskDirective extends AskDirectiveBase {
  ask_type: "repo-scope";
  response_route: "command";
  choices: AskChoice[];
  repo_facts?: RepoFacts;
  estimate_note?: string;
}

// What a large analysis covers and costs in time, as facts the agent words:
// the repositories, their lines by git where every one could be counted, and
// about how many minutes each takes at this depth.
export interface RepoFacts {
  repositories: number;
  lines?: number;
  minutes_per_repository: { low: number; high: number };
}

// After Units Generation is approved, the work's repos changed: under Guard
// Policy strict, do its Units still stand? "They stand" runs `next`, which
// carries on and records it; the other choice goes back to Units Generation.
export interface UnitsReposAskDirective extends AskDirectiveBase {
  ask_type: "units-repos";
  response_route: "command";
  choices: AskChoice[];
}

// The one offer to write repos.json from the repos found here. Each choice is
// one complete command.
export interface ReposManifestAskDirective extends AskDirectiveBase {
  ask_type: "repos-manifest";
  response_route: "command";
  choices: AskChoice[];
}

// A compose the agent read as adding, splitting or dropping a Unit, once the
// work is past Units Generation: go back to Units Generation, or run it as
// separate work. Each choice is one complete command.
export interface UnitPlanChangeAskDirective extends AskDirectiveBase {
  ask_type: "unit-plan-change";
  response_route: "command";
  choices: AskChoice[];
}

// A change on the shared plan that the lead's checkout did not write: keep it,
// or take it out at the lead's next write, each one complete command; put as a
// step of its own, also Not now, which runs nothing.
export interface LeadPlanChangeAskDirective extends AskDirectiveBase {
  ask_type: "lead-plan-change";
  response_route: "command";
  choices: AskChoice[];
}

// Deleting archived work would lose something for good, or leave the team's
// plan open: Delete it, whose command comes back to the engine bound to what was
// shown, or Not now, which runs nothing.
export interface IntentDeleteAskDirective extends AskDirectiveBase {
  ask_type: "intent-delete";
  response_route: "command";
  choices: AskChoice[];
}

// In team-owned Construction on the workspace's own repository, a hand-over
// between people put as one question at the moment it is due: share the plan
// with the teams, take a Unit in another clone, publish a finished Unit, review
// and merge a published one, push main after a land. Taking a Unit and
// reviewing one can share one question. Each choice is one complete command;
// the one that does not take it runs `next`.
export const TEAM_HANDOVERS = ["share", "join", "publish", "review", "push", "catch-up"] as const;
export type TeamHandover = (typeof TEAM_HANDOVERS)[number];
export interface TeamHandoverAskDirective extends AskDirectiveBase {
  ask_type: "team-handover";
  response_route: "command";
  handovers: TeamHandover[];
  choices: AskChoice[];
  /** The Unit a publish offer is for: the claimed checkout's done step. */
  unit?: string;
}

// A Unit a team can take, or carry on, as a piece of work of its own here. Each
// choice is one complete command.
export interface UnitTakeAskDirective extends AskDirectiveBase {
  ask_type: "unit-take";
  response_route: "command";
  choices: AskChoice[];
  /** Someone else's builds the question lists as being built, each with the take command that carries it on (carryOnNote). */
  carry_on?: CarryOnCommand[];
}

/** A build the take look lists as being built by someone else, and the take command that carries it on. */
export interface CarryOnCommand {
  unit: string;
  command: string;
}

// Someone else's build is never a choice; the person's own words ask to carry
// it on, and this names the command for each one listed as being built.
export function carryOnNote(carryOn: readonly CarryOnCommand[] | undefined): string {
  if (carryOn === undefined || carryOn.length === 0) return "";
  return " When their words ask to carry on a build the question lists as being built, run its command: " +
    `${carryOn.map((entry) => `${entry.unit}: \`${entry.command}\``).join("; ")}.`;
}

// A team's proposed change to a shared input, at the home: the person's own
// words answer it; the agent fills amend_command with the answer and them.
export interface UnitAmendAskDirective extends AskDirectiveBase {
  ask_type: "unit-amend";
  response_route: "command";
  choices: AskChoice[];
  amend_command: string;
}

// The lead's sign-off of a team's result, in their own words.
export interface UnitSignoffAskDirective extends AskDirectiveBase {
  ask_type: "unit-signoff";
  response_route: "command";
  choices: AskChoice[];
  signoff_command: string;
}

// A team's Unit the home turned down, at the end of its build: back to Code
// Generation, or not now.
export interface UnitTurnedDownAskDirective extends AskDirectiveBase {
  ask_type: "unit-turned-down";
  response_route: "command";
  choices: AskChoice[];
}

// The work selected was set up with a newer AI-DLC than this build reads, or the
// project's AI-DLC files were set up by a newer release, on an
// install that updates itself: update and carry on, or not now. Each choice is
// one complete command; neither has an id on the record.
export interface AiDlcUpdateAskDirective extends AskDirectiveBase {
  ask_type: "ai-dlc-update";
  response_route: "command";
  choices: AskChoice[];
}

// The lead's newer version of a shared input against the copy the team keeps:
// neither choice has a command, and the two files are the agent's to read.
export interface UnitLeadChangeAskDirective extends AskDirectiveBase {
  ask_type: "unit-lead-change";
  response_route: "command";
  choices: AskChoice[];
  unit: string;
  copy_file: string;
  lead_file: string;
}

// A copy a team changed, offered once per its text: send it home for the
// shared plan's owner to approve, or keep it here only.
export interface UnitProposeAskDirective extends AskDirectiveBase {
  ask_type: "unit-propose";
  response_route: "command";
  choices: AskChoice[];
}

// A Unit this build started early on, merged at the home: move the build onto
// the integration branch, or not now.
export interface UnitMoveOntoAskDirective extends AskDirectiveBase {
  ask_type: "unit-move-onto";
  response_route: "command";
  choices: AskChoice[];
}

// A pushed Unit whose main changed its own files: bring main in by a merge, or
// not now.
export interface UnitMainMovedAskDirective extends AskDirectiveBase {
  ask_type: "unit-main-moved";
  response_route: "command";
  choices: AskChoice[];
}

// A take its record's repository refused for want of access, with a fork in
// the person's clone of it: push the Unit's branch there early, or not now.
export interface UnitToForkAskDirective extends AskDirectiveBase {
  ask_type: "unit-to-fork";
  response_route: "command";
  choices: AskChoice[];
  /** The empty commit's message file: the message the question shows, which the push choice's command carries. */
  commit_message_file?: string;
}

// A Unit's likely repos not checked out here: clone them where repos.json puts
// them, or not now.
export interface UnitCloneAskDirective extends AskDirectiveBase {
  ask_type: "unit-clone";
  response_route: "command";
  choices: AskChoice[];
}

// The end of a Unit's build: push it home, or not now.
export interface UnitPushAskDirective extends AskDirectiveBase {
  ask_type: "unit-push";
  response_route: "command";
  choices: AskChoice[];
  /** The build's message file: the commit message the question shows, which every push choice's command carries. */
  commit_message_file?: string;
}

export interface NewWorkRoutingAskDirective extends AskDirectiveBase {
  ask_type: "new-work-routing";
  response_route: "next";
  new_work_description: string;
  proposed_scope: string;
  /** Existing unselected intent record-dir selectors, when the clone-local cursor is missing. */
  available_intents?: string[];
  /** One complete `next intent` command per available_intents selector, with the name the question shows for it. */
  select_commands?: Array<{ selector: string; command: string; name?: string }>;
  /** Option 3 for a listed record: one complete command per selector that selects it, then reshapes it. */
  reshape_commands?: Array<{ selector: string; command: string; name?: string }>;
  /** Engine-authored numbered rendering for prose-only harnesses such as Kiro. */
  numbered_prose_question: string;
  /** Option 2 with the proposed scope. */
  new_intent_command: string;
  /** Option 2 with a human-corrected scope: one complete command per valid scope. */
  scope_commands: ScopeCommandRow[];
  /** Option 3, after any required record selection. */
  compose_command: string;
  /** Option 1 for the active workflow the question named; absent when the human selects a record. */
  continue_command?: string;
  claimable_units?: undefined;
  claimed_units?: undefined;
  waiting_units?: undefined;
  recovery_choice?: undefined;
}

export interface UnitClaimAskDirective extends AskDirectiveBase {
  ask_type: "unit-claim";
  response_route: "claim";
  claimable_units: string[];
  claimed_units: Array<{ unit: string; holder: string }>;
  waiting_units: Array<{ unit: string; blocked_by: string[] }>;
  new_work_description?: undefined;
  proposed_scope?: undefined;
  available_intents?: undefined;
  recovery_choice?: undefined;
}

export interface LegacyPlanApprovalRecoveryAskDirective
  extends AskDirectiveBase {
  ask_type: "legacy-plan-approval-recovery";
  response_route: "next";
  recovery_choice: "Recover Plan Approval";
  new_work_description?: undefined;
  proposed_scope?: undefined;
  available_intents?: undefined;
  claimable_units?: undefined;
  claimed_units?: undefined;
  waiting_units?: undefined;
}

export interface GuardRecoveryAskDirective extends AskDirectiveBase {
  ask_type: "guard-recovery";
  response_route: "execute-remedy";
  stage: string;
  unit?: string;
  reason_codes: string[];
  remedies: GuardRemedy[];
  // Present only on the terminal ask (empty remedies): the signature of the
  // guard state that has no authority-preserving exit, for escalation.
  state_signature?: string;
  // The ways on are the conductor's own work: it carries out the first that
  // applies without putting the question to the person. Never published.
  agent_work?: true;
  // Terminal ask only: the refusal as the tool told it, for the conductor. The
  // question carries the person's words.
  detail?: string;
  new_work_description?: undefined;
  proposed_scope?: undefined;
  available_intents?: undefined;
  claimable_units?: undefined;
  claimed_units?: undefined;
  waiting_units?: undefined;
  recovery_choice?: undefined;
}

// plan-approval: the engine asks the person to approve a Code Generation plan
// (or several ready Unit plans at once). The human-turn hook keeps the reply in
// the person's own words and records an exact pick; the conductor shows the
// question, ends the turn, records the choice the person made with `log answer
// --checkpoint plan-approval`, and runs `next`.
export interface PlanApprovalAskDirective extends AskDirectiveBase {
  ask_type: "plan-approval";
  response_route: "next";
  stage: "code-generation";
  /** Present for a single Unit's plan. */
  unit?: string;
  plan_approval: PlanApprovalAskContent;
  new_work_description?: undefined;
  proposed_scope?: undefined;
  available_intents?: undefined;
  claimable_units?: undefined;
  claimed_units?: undefined;
  waiting_units?: undefined;
  recovery_choice?: undefined;
}

export type AskDirective =
  | ScopeConfirmAskDirective
  | ComposeOfferAskDirective
  | IntentPickAskDirective
  | UnitPausedAskDirective
  | ProjectTypeAskDirective
  | ConstructionStaffingAskDirective
  | RepoScopeAskDirective
  | UnitsReposAskDirective
  | UnitPlanChangeAskDirective
  | LeadPlanChangeAskDirective
  | IntentDeleteAskDirective
  | TeamHandoverAskDirective
  | ReposManifestAskDirective
  | UnitTakeAskDirective
  | UnitPushAskDirective
  | UnitTurnedDownAskDirective
  | UnitLeadChangeAskDirective
  | UnitProposeAskDirective
  | UnitMoveOntoAskDirective
  | UnitMainMovedAskDirective
  | UnitToForkAskDirective
  | UnitCloneAskDirective
  | UnitAmendAskDirective
  | UnitSignoffAskDirective
  | AiDlcUpdateAskDirective
  | NewWorkRoutingAskDirective
  | UnitClaimAskDirective
  | LegacyPlanApprovalRecoveryAskDirective
  | GuardRecoveryAskDirective
  | PlanApprovalAskDirective;

// print — print verbatim and stop (status / help / doctor / version).
export interface PrintDirective {
  kind: "print";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  message: string;
  /** As on an ask: the request named a document in the project. */
  document_note?: string;
  /** The step waits on the person: the agent ends its turn after it (a blocking check's Fix or Override). */
  ends_turn?: true;
  // next_stage: on the reply that opens (or re-opens) a stage's approval gate,
  // the stage the Approve option continues to, computed when the gate opens so
  // a plan change made during the stage is in it. null = the final in-scope
  // stage. Same meaning as run-stage's next_stage.
  next_stage?: string | null;
  // On the same gate reply: the person's change requests at this gate since it
  // was last approved, counted from the audit trail so a park keeps it; absent
  // when there are none. accept_as_is says when that count opens the third
  // option: "offered" adds Accept as-is to this question, "next-revision" adds
  // the note that it comes after one more round of changes.
  revision_cycle?: number;
  accept_as_is?: "offered" | "next-revision";
  /** On the reply that opens or shows the gate: its question's id on the record. */
  question_id?: string;
  /** The agent's step to draft a Unit's commit message: the file it drafts it in. */
  commit_message_file?: string;
  // On a step that says where things stand and ends the turn, for the agent:
  // the commands for what the person may say back to the board, and each offer
  // the step makes the person, in their words as a question, with the choices,
  // what each means where the offer says it, and what each runs.
  board_note?: string;
  offers?: Array<{ question: string; choices: Array<{ label: string; detail?: string; command?: string; recommended?: true }> }>;
  /** As on the take question: someone else's builds listed as being built, with the command that carries each on. */
  carry_on?: CarryOnCommand[];
}

// error — stop with an error (unknown scope, mutually-exclusive flags, init
// guard, malformed stage file). The message is shown to the user verbatim.
export interface ErrorDirective {
  kind: "error";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  message: string;
}

// done — stop the loop (workflow or single-stage complete). `reason` records
// why the loop ended. A `report` that committed a step and left the workflow
// running sets `workflow_continues`: the conductor runs `next` at once instead
// of presenting a completion (#1411).
export interface DoneDirective {
  kind: "done";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  reason: string;
  workflow_continues?: true;
  // For the agent: a Unit's build not pushed yet, and the command for the person's "push".
  done_note?: string;
}

// parked - the workflow was intentionally parked mid-flow (a human resumes it
// later via /aidlc --resume). Distinct from `done` (which means "workflow
// complete"): a parked workflow has in-scope stages still pending. The Stop
// hook treats `parked` as a terminal allow, so the conductor can end its turn
// at a clean inter-stage boundary instead of rubber-stamping stages to reach
// `done` (issue #367). `stage` names the slug the workflow parked at.
export interface ParkedDirective {
  kind: "parked";
  /** Optional spoken line for the user; presentation only (see NarrationField). */
  narration?: NarrationField;
  reason: string;
  stage: string;
}

export interface StageValidityAdvisory {
  state: "drifted" | "untracked" | "unavailable";
  directly_stale: string[];
  needs_revalidation: string[];
  untracked: string[];
  earliest_affected_stage: string | null;
  warning: string;
}

export interface NoticeDirective {
  kind: "notice";
  narration?: NarrationField;
  message: string;
  /** The claimed Unit the notice says is complete and approved in this checkout. */
  unit?: string;
}

// The Directive union — the engine emits exactly one of these per `next`.
type DirectivePayload =
  | LoadSteeringDirective
  | RunStageDirective
  | DispatchSubagentDirective
  | InvokeSwarmDirective
  | PresentGateDirective
  | AskDirective
  | PrintDirective
  | ErrorDirective
  | DoneDirective
  | ParkedDirective
  | NoticeDirective;

/**
 * `stage_validity` is universal and advisory; `kind` still owns routing.
 * `change_notices` is universal too: the one-line sentences for input changes a
 * governed checkpoint accepted under Change Control `relaxed`, already worded
 * for the human, each said once verbatim.
 */
export type Directive = DirectivePayload & {
  stage_validity?: StageValidityAdvisory;
  change_notices?: string[];
  /** stageValidityNote(), beside stage_validity on every kind but a rules part. */
  stage_validity_note?: string;
  /** CHANGE_NOTICES_NOTE, beside change_notices on every kind but a rules part. */
  change_notices_note?: string;
  /** offerStep(), beside a line that offers to leave a path out of the source checks. */
  offer_note?: string;
};

export type ValidationResult =
  | { valid: true; data: Directive }
  | { valid: false; errors: string[] };

// --- Exported constants (imported by tests) ---

// The 11 kinds, in the engine design's catalogue order. Used both for the unknown-kind
// error message and as the discriminator allowlist.
export const VALID_KINDS = [
  "load-steering",
  "run-stage",
  "dispatch-subagent",
  "invoke-swarm",
  "present-gate",
  "ask",
  "print",
  "error",
  "done",
  "parked",
  "notice",
] as const;

// The mode enum carried by run-stage / dispatch-subagent. Mirrors
// aidlc-stage-schema.ts VALID_MODES (the directive's mode is read straight off
// the stage node, so the value set is identical).
export const VALID_MODES = ["inline", "subagent", "pipeline", "mob", "agent-team"] as const;
export const VALID_REVIEW_CLASSES = ["adversarial", "advisory"] as const;

// Per-kind allowed-key sets. A field outside its kind's set is rejected as an
// unknown key (mirrors aidlc-stage-schema.ts KNOWN_FIELDS). `kind` is always
// allowed. The string-array fields a kind requires are listed in
// KIND_STRING_ARRAY_FIELDS below; the rest are scalars checked individually.
const RUN_STAGE_FIELDS = [
  "kind",
  "stage",
  "phase",
  "lead_agent",
  "support_agents",
  "mode",
  "pipeline",
  "single",
  "depth",
  "test_strategy",
  "inline_context_paths",
  "lead_persona",
  "inline_context_after_check",
  "context_warnings",
  "kept_replies",
  "parked_reply",
  "gate",
  "gate_note",
  "protocol_note",
  "answer_mode_note",
  "context_note",
  "inputs_note",
  "plan_note",
  "other_work_note",
  "brought_files_note",
  "brief_note",
  "ceremony_note",
  "unit_gate",
  "construction_policy",
  "construction_policy_note",
  "construction_checkpoint",
  "swarm_checkpoint",
  "artifact_reuse",
  "questions_answered",
  "memory_path",
  "consumes",
  "produces",
  "repos_note",
  "units_note",
  "repo_facts",
  "estimate_note",
  "rules_in_context",
  "rules_content",
  "rules_held",
  "rules_held_note",
  "sensors_applicable",
  "ceremony",
  "answer_mode",
  "stage_file",
  "reviewer",
  "review_artifact",
  "reviewer_max_iterations",
  "review_class",
  "protocol_modules",
  "swarm_settled",
  "gate_only",
  "revision_cycle",
  "accept_as_is",
  "question_id",
  "unit_record_step",
  "build_settled",
  "questions_only",
  "approve_together",
  "conductor_persona",
  "next_stage",
  "unit",
  "wave",
  "consumes_absent",
  "legacy_plan_approval_choices",
  "plan_approval",
] as const;

const LOAD_STEERING_FIELDS = [
  "kind",
  "stage",
  "bundle",
  "part",
  "parts",
  "receipt",
  "next",
  "conductor_persona",
  "offer_autonomy",
  "rules_content",
] as const;

// dispatch-subagent = shared run-stage fields + `worker`; the isolated-run
// marker belongs only to the emitted run-stage kind.
const DISPATCH_SUBAGENT_FIELDS = [
  ...RUN_STAGE_FIELDS.filter(
    (field) =>
      field !== "single" &&
      field !== "depth" &&
      field !== "test_strategy" &&
      field !== "wave" &&
      field !== "protocol_modules" &&
      field !== "swarm_settled" &&
      field !== "gate_only" &&
      field !== "revision_cycle" &&
      field !== "accept_as_is" &&
      field !== "unit_record_step" &&
      field !== "build_settled" &&
      field !== "questions_only" &&
      field !== "approve_together" &&
      field !== "legacy_plan_approval_choices" &&
      field !== "plan_approval",
  ),
  "worker",
] as const;

const INVOKE_SWARM_FIELDS = [
  "kind",
  "units",
  "batch",
  "resume_existing",
  "stage",
  "stage_file",
  "reviewer",
  "review_artifact",
  "reviewer_max_iterations",
  "review_class",
  "protocol_modules",
  "repo",
  "legacy_plan_approval_choices",
  "plan_approval",
  "verification_command_authorized",
] as const;
const PRESENT_GATE_FIELDS = ["kind", "stage", "phase", "memory_path"] as const;
const ASK_FIELDS = [
  "kind",
  "question",
  "question_id",
  "question_note",
  // The request names a document in the project: how to add it to the knowledge
  // base instead of reading it by hand (a live run read a PDF with ad hoc
  // python3, so the person saw raw bytes and a permission prompt).
  "document_note",
  "ask_type",
  "response_route",
  "confirm_command",
  "amend_command",
  "signoff_command",
  "copy_file",
  "lead_file",
  "compose_command",
  "scope_commands",
  "select_commands",
  "reshape_commands",
  "stage",
  "unit",
  "resume_command",
  "new_intent_command",
  "continue_command",
  "new_work_description",
  "proposed_scope",
  "available_intents",
  "numbered_prose_question",
  "claimable_units",
  "claimed_units",
  "waiting_units",
  "recovery_choice",
  "reason_codes",
  "remedies",
  "state_signature",
  "agent_work",
  "detail",
  "plan_approval",
  "existing_code_command",
  "new_project_command",
  "choices",
  "repo_facts",
  "estimate_note",
  "handovers",
  // The take question: someone else's builds listed as being built, each with
  // the command that carries it on (carryOnNote).
  "carry_on",
  // The push question: the file the commit message it shows is in.
  "commit_message_file",
] as const;
const PRINT_FIELDS = [
  "kind", "message", "ends_turn", "next_stage", "document_note", "revision_cycle", "accept_as_is", "question_id", "offers",
  "carry_on", "commit_message_file",
] as const;
const ERROR_FIELDS = ["kind", "message"] as const;
const DONE_FIELDS = ["kind", "reason", "workflow_continues", "done_note"] as const;
const PARKED_FIELDS = ["kind", "reason", "stage"] as const;
const NOTICE_FIELDS = ["kind", "message", "unit"] as const;

// `narration` is legal on EVERY kind, so it is folded into each allowed-key set
// centrally rather than repeated in eleven literals. A presentation field carries no
// per-kind meaning: the conductor speaks it when present and works silently when
// absent, on any kind. Folding it here also means a future emission point can
// attach a line without touching this file.
const NARRATION_FIELD = "narration" as const;
const STAGE_VALIDITY_FIELD = "stage_validity" as const;
const CHANGE_NOTICES_FIELD = "change_notices" as const;
const STAGE_VALIDITY_NOTE_FIELD = "stage_validity_note" as const;
const CHANGE_NOTICES_NOTE_FIELD = "change_notices_note" as const;
// The agent's step on a yes, where a line for the person offers to leave a path out (offerStep).
const OFFER_NOTE_FIELD = "offer_note" as const;
// The commands for the person's words about the Units: at a team home, every
// step's for the teams' Units; while who builds them can still be said, its setter.
const BOARD_NOTE_FIELD = "board_note" as const;

// Every kind's set gains `narration`, so the per-kind literals above stay the
// record of what is kind-SPECIFIC and this one helper adds what is universal.
function withNarration(fields: readonly string[]): readonly string[] {
  return [
    ...fields, NARRATION_FIELD, STAGE_VALIDITY_FIELD, CHANGE_NOTICES_FIELD,
    STAGE_VALIDITY_NOTE_FIELD, CHANGE_NOTICES_NOTE_FIELD, OFFER_NOTE_FIELD, BOARD_NOTE_FIELD,
  ];
}

const KNOWN_FIELDS_BY_KIND: Readonly<Record<DirectiveKind, readonly string[]>> = {
  "load-steering": withNarration(LOAD_STEERING_FIELDS),
  "run-stage": withNarration(RUN_STAGE_FIELDS),
  "dispatch-subagent": withNarration(DISPATCH_SUBAGENT_FIELDS),
  "invoke-swarm": withNarration(INVOKE_SWARM_FIELDS),
  "present-gate": withNarration(PRESENT_GATE_FIELDS),
  ask: withNarration(ASK_FIELDS),
  print: withNarration(PRINT_FIELDS),
  error: withNarration(ERROR_FIELDS),
  done: withNarration(DONE_FIELDS),
  parked: withNarration(PARKED_FIELDS),
  notice: withNarration(NOTICE_FIELDS),
};

// --- Agent notes ---
//
// A host can run the agent with no AI-DLC skill or protocol loaded (seen live on
// Kiro IDE for a whole journey), so a rule that lives only there is missed: the
// person's own edit was called stray and their redo question answered for them.
// A rule that rides inside the step is followed. So a field the agent must pass
// on to the person, and a step the agent got stuck on, carry one sentence for
// the agent beside it. Errors carry none of their own but the step on a yes to
// what they offer: many are the agent's to repair, and said word for word they
// would put the engine's words in front of the person.
//
// The same seam carries every branch the skill rows used to make on a field
// ("when answer_mode.ask is true, offer the choice"): the agent read the
// condition aloud between tool calls, and Kiro CLI and Claude Code showed it to
// the person. The engine makes the branch here and writes the instruction. A
// note never names a JSON field, because a note that does is read back too
// ("The request carries a change_notices line I must relay to you"): it carries
// the content, or points by meaning.

// The person's yes to the warning's redo question reopens the stage it names.
export function stageValidityNote(invocation: string, stage: string | null): string {
  return "Say the warning beside this note about their finished stages to the person word for word, as your own " +
    "sentence with nothing in front of it, if you have not said it in this chat yet, then carry on with this step; " +
    "it is about their own change, so never say who made it or call it stray or a mistake." +
    (stage ? ` If their next reply says yes to it, run \`${invocation} next --stage ${stage}\` and follow the step ` +
      "it returns." : "");
}
// The one order for a line the person must hear, in the step and in Kiro CLI's
// hand-over of a step it ran itself. The last message before they reply is the
// one every host shows: Copilot CLI headless writes one message a turn and
// `claude -p` prints only the last, so a line said as its step came was lost
// there (say-once-lands' measure).
export const SAY_ONCE_BEFORE_THEY_REPLY =
  "once, as written (only a verb's tense may change to fit when you say it), as your own sentence with nothing in " +
  "front of it, in the last message you write before they reply (when you end your turn with a question, the text " +
  "you write just before it)";
// The rest of that order for the lines a step carries for the person.
export const ADD_NOTHING_ABOUT_WHY = "and add nothing about why";
export const CHANGE_NOTICES_NOTE =
  `Say each notice listed beside this note to the person ${SAY_ONCE_BEFORE_THEY_REPLY}, ${ADD_NOTHING_ABOUT_WHY}.`;

// Every question the engine asks: whose it is, and what a pick does. A choice's
// command answers the question; a routing command returns the next step, a
// record command (`log answer`, `unit resume`) returns none, so `next` follows.
// A question with one choice is said as its numbered question, since a picker
// such as Claude Code's takes two options or more. The engine makes that call:
// a skill sentence that named the case was read aloud to the person.
export function questionNote(invocation: string, oneChoice = false, next = `${invocation} next`): string {
  const show = oneChoice ? "say its numbered question to them as given" : "show it to them with its choices as given";
  return `This question is for the person, not for you: ${show}, end your turn, and act only on their reply. ` +
    "When their reply picks one of the choices (its number, its words, or their own words for it), run that " +
    "choice's command; act on the step it returns, or run `" + next + "` when it returns none. " +
    "Anything else is their own words: read what they meant.";
}

// The Take question names the label a claim carries and offers another: the
// person's name for their team is theirs to read, the flag is the tool's.
const TEAM_NAME_NOTE = "When they take a Unit and give their team another name than the one the question offers, " +
  "add `--team '<that name>'` to that Take choice's command.";

// A take builds in the space the person works in; the space is theirs to name
// where to build, and a team they mention never picks one (team names change).
// A question that ends in a commit AI-DLC makes for the person shows the
// commit message its file holds: the person's own words replace it there,
// whole, and the choice they pick carries it. The push's note says "push choice".
const commitMessageNote = (choice: string): string => "The commit message the question shows is the one in the file " +
  "commit_message_file names: when they give their own, write it there with your file tool, never a shell, exactly as " +
  `they gave it, in place of the one shown, then run the command of the ${choice} they pick.`;

export const TAKE_SPACE_NOTE = "When they say which space to build it in, in their own words (such as \"take it in the " +
  "web space\" or \"build this in payments\"), add `--space '<that space>'` to the Start choice's command; naming " +
  "themselves or their team is not that.";

// Which repos Reverse Engineering reads: the names are the person's, the
// command takes them exactly; the engine checks each one. "Only some" has no
// command of its own, so `next` waits until the names are set. A request that
// already said which is that answer: the person is not asked it again.
export function repoScopeQuestionNote(invocation: string): string {
  const intent = invocation.replace(/aidlc-orchestrate\.ts$/, "aidlc-utility.ts intent").replace(/ orchestrate$/, " intent");
  return "When the person's own words already said which repositories to read, all of them or named ones, do not " +
    "put this question: run `" + intent + " set-repos --all` or `" + intent + " set-repos <names>`, then `" +
    invocation + " next`. Otherwise this question is for the person, not for you: show it to them with its " +
    "choices as given, end your turn, " +
    "and act only on their reply. When they want all of the repositories, run the Read all choice's command, then `" +
    invocation + " next`. When they want only some, run `" + intent + " set-repos <names>` with the folder names " +
    "they mean, comma-separated, then `" + invocation + " next`; when their reply does not say which, ask which " +
    "ones and end your turn without running `next`. Anything else is their own words: read what they meant.";
}

// How the agent says what a large analysis covers and costs in time: the facts
// are in repo_facts; the agent words them, with the question it goes with or
// once before the analysis starts.
export function repoEstimateNote(facts: RepoFacts, withQuestion: boolean): string {
  const { low, high } = facts.minutes_per_repository;
  const size = facts.lines === undefined ? "" : `, about ${facts.lines} lines between them by git's count`;
  return `Reading them covers ${facts.repositories} repositories${size}; each takes about ${low} to ${high} minutes ` +
    "at this depth, several at once when they run side by side. " +
    (withQuestion
      ? "Say this to the person with the question, in your own words, and what a narrower set they name would take."
      : "Tell the person once, in your own words, before the analysis starts.");
}

// A proposed change to a shared input: the person's own words answer it.
export function unitAmendQuestionNote(invocation: string): string {
  return questionNote(invocation) + " Their words answer it: when they approve or turn it down, run amend_command " +
    "with --answer approve or --answer reject, after writing their words, as they typed them, to the file it names with " +
    "your file tool, never a shell; anything else leaves it waiting.";
}

// The plain note sends the agent on to the next step after a pick with no command, so what the first choice asks of it
// is said here. Nothing but the agent holds the build while they compare.
export function unitLeadChangeQuestionNote(invocation: string, unit: string, copyFile: string, leadFile: string): string {
  const name = (path: string): string => path.split("/").at(-1) ?? path;
  return `${questionNote(invocation)} When they pick Compare them first: read ${name(copyFile)} and ${name(leadFile)}, tell them in ` +
    `plain words where the two differ and what each difference means for ${unit}, ask what their copy should have, and end your turn. ` +
    `When they have said it, change their copy as they say, then run \`${invocation} next\`.`;
}

// The routing question asked while no piece of work is selected: continue and
// reshape act on one of the pieces it lists, so those answers need the piece.
export function routingRecordsQuestionNote(invocation: string): string {
  return questionNote(invocation) + " Their continue or reshape answer is about one of the pieces of work the " +
    "question lists: when their reply names which, run that piece's own continue or reshape command; when it does " +
    "not, show only those pieces as a numbered list with Other, end your turn, and run the command of the one they name.";
}

// The plan offer: "Use a different plan" needs the plan named, so that pick
// shows the plans the step lists (each with its length) and runs the one named.
export function planOfferQuestionNote(invocation: string): string {
  return questionNote(invocation) + ' Their "Use a different plan" answer needs the plan named: show the plans this ' +
    "step lists, each with its length, as a numbered list with Other, end your turn, and run the command of the plan " +
    "they pick or name.";
}

// The person's own word for this work comes before the team's memory text: the
// reading step here and the share's own step (shareMain) both say it with this.
export const PERSONS_STANCE_FIRST = "when the person has said whether this work builds a thin end-to-end slice " +
  "first, that is the stance: on if they want one, off if they do not. Otherwise";

export function unresolvedGateNote(invocation: string): string {
  return `Do no work on this stage yet: ${PERSONS_STANCE_FIRST} read the "## Walking Skeleton" section of the memory ` +
    "text (project.md over team.md over org.md) and settle what the team says it does: on if the team always runs a " +
    "walking skeleton, off if it says it does not run one, scope-dependent if it says neither. Run " +
    `\`${invocation} report --skeleton-stance <on|off|scope-dependent>\` with that stance, then run \`${invocation} next\` ` +
    "and follow the step it returns.";
}

// An approval gate shown again: the stage's work and review are settled.
export function gateOnlyNote(): string {
  return "This stage's work and its review are done: show its approval question again and end your turn; do not " +
    "run the stage again or change what it produced.";
}

// The step whose note is gateOnlyNote, in the notes' own order: the agent shows
// the gate and ends its turn, so the engine marks the turn as ended there.
export function showsGateAgain(d: Record<string, unknown>): boolean {
  return d.kind === "run-stage" &&
    (d.construction_checkpoint as { command_authorized?: unknown } | undefined)?.command_authorized !== false &&
    d.gate !== GATE_UNRESOLVED &&
    d.gate_only === true;
}

// The protocol files a step runs by, named from its own stage file, so a chat
// with no skill loaded reads them (seen live: a Unit's step looped on a review
// and an autonomy question the agent never knew about).
// A change the person asks of the code plan goes after the choice, in every
// step that names the plan question's answer: the recorder never takes it from
// their words (recordPlanApprovalAnswer). An approval that asks for a change
// approves neither plan: not the one shown, which is without their change, nor
// the changed one, which they have not seen until `next` shows it.
export const PLAN_CHANGE_DETAILS =
  "(a change they ask for instead of approving is Request Changes, with what to change after it: " +
  "--details 'Request Changes: <what they asked>'; when they approve and ask for a change, make it in the plan " +
  "and record no choice)";

// The plan question's answer is recorded as the person's choice, then the
// step goes on; with no skill loaded nothing else names that command. `next`
// is an isolated run's own (the question's `plan_approval.next`).
export function planApprovalQuestionNote(invocation: string, logInvocation: string, next = `${invocation} next`): string {
  return `${questionNote(invocation, false, next).replace(/\.$/, "")}. When they answer, record the choice they made with ` +
    `\`${logInvocation} answer --stage code-generation --checkpoint plan-approval --details '<their choice>'\` ` +
    `${PLAN_CHANGE_DETAILS}, then run \`${next}\`.`;
}

export function protocolNote(stageFile: string, modules: readonly string[]): string | null {
  const at = stageFile.indexOf("/aidlc-common/");
  if (at < 0) return null;
  const dir = `${stageFile.slice(0, at)}/aidlc-common/protocols`;
  const files = [`${dir}/stage-protocol.md`, ...modules.map((module) => `${dir}/stage-protocol-${module}.md`)];
  return `Unless this chat already holds them, read ${files.join(", ")} before this step's work: they say how it runs.`;
}

// The step before a wave that asks one Unit's questions in the chat, where the
// person is; the builders the wave hands out cannot ask them.
export function unitQuestionsNote(unit: string, invocation: string): string {
  return `This step is only ${unit}'s questions for this stage (the stage file's QUESTION-ONLY mode): ask them ` +
    "and take the person's answers into the questions file (with nothing to ask, write the file with a line saying " +
    "so), confirm their summary when this step's notes ask for it, and write none of the stage's documents; the " +
    `builders write them from the answers. ${unitStepNote(invocation)}`;
}

export function unitStepNote(invocation: string): string {
  return "This Unit's step has no gate of its own: do not report it or ask the person to approve it; when its " +
    `work for this stage is done, run \`${invocation} next\` and follow the step it returns.`;
}

/** The Construction autonomy choice's question and its choices, as the protocol words them. */
export const AUTONOMY_CHOICE_QUESTION = "How should I continue building the remaining work?";
export const AUTONOMY_CHOICES = ["Continue automatically", "Review each checkpoint"] as const;

/**
 * The Construction autonomy choice, as a step. A live Kiro IDE run with no skill
 * loaded never put it to the person, so they were never asked how to carry on.
 * The question and the two choices are the protocol's own
 * (stage-protocol-units.md, "Autonomy choice"), and only the setter
 * records the answer: `log decision` would record words with no grant.
 */
export function autonomyChoiceNote(boltInvocation: string): string {
  const [automatically, eachCheckpoint] = AUTONOMY_CHOICES;
  return `Before this step's work, put one question to the person: "${AUTONOMY_CHOICE_QUESTION}", with the choices ` +
    `"${automatically}" (through the ordinary completion checkpoints; plans, enabled ` +
    `summaries, the verification command and failures still come to them) and "${eachCheckpoint}" (they approve ` +
    `each one). It is theirs to answer: never answer it yourself and never infer it from silence. Record what they ` +
    `say with \`${boltInvocation} set-autonomy --mode autonomous --message <id>\` (Continue automatically, with ` +
    "<id> the message they chose it in) or `--mode gated` (Review each checkpoint), then run `next` again for the policy " +
    "that now applies.";
}

/**
 * Who writes a review, as a step. In the same run the agent wrote the
 * reviewer's file itself and recorded READY, so the person got a review their
 * reviewer never wrote.
 */
export function reviewRequestNote(
  reviewer: string,
  reviewFile: string,
  recordVerdict: string,
  dispatchAgent: string | null = null,
  carried: readonly string[] = [],
): string {
  // A reviewer copy (Kiro) is dispatched by its own name; the brief and
  // the verdict keep the reviewer's.
  const dispatch = dispatchAgent === null
    ? `Dispatch ${reviewer} as a subagent`
    : `Dispatch ${dispatchAgent} (${reviewer} with this review's read scope; if Kiro has no agent by that name, ` +
      `dispatch ${reviewer} instead and tell the person in one line that this review runs without the reviewer ` +
      `read-scope check) as a subagent, name ${reviewer} as the reviewer in the brief,`;
  return `${dispatch} and have it write ${reviewFile}: that file is the reviewer's, so never ` +
    `write it yourself and never stand in for it. When its verdict is back, record it with \`${recordVerdict}\`.` +
    (carried.length === 0 ? "" : carried.length === 1
      ? ` Its brief carries this line word for word: ${carried[0]}`
      : ` Its brief carries these lines word for word: ${carried.join(" ")}`);
}

// The step after a stage's verdict is recorded (#2400), as the logger decides
// it: one branch, with its exact command. A verdict no further pass follows
// leads into the skill's ordered completion sequence at its next step,
// stage-completion verification, named here and owned there. What the person
// wrote comes before it: their branch is `next` alone. The gate's Review brief
// is named with its command too: an agent that no longer holds the reviewer
// protocol (after a compaction) otherwise guesses at the tool. A Unit's step
// after its last pass is its route's (the next Unit, its checkpoint, a team's
// Unit gate), so it is `next`, after the Unit's completion when it is still open.
// The re-check of the agent's own fixes, when the logger names it, comes first:
// the one exception before the rest of the step.
export type ReviewVerdictStep =
  | { kind: "person-wrote"; next: string }
  | { kind: "next-pass"; request: string }
  | { kind: "unit"; next: string; complete?: string }
  | { kind: "learnings" | "gate"; report: string; summary: boolean; brief: string; recheck?: string }
  | {
    kind: "reply-stands";
    stage: string;
    replies: ReadonlyArray<{ id: string; at: string }>;
    approve: string;
    reject: string;
    report: string;
    brief: string;
  };
const NO_FURTHER_PASS = "No further review pass follows: run stage-completion verification, then ";
const noFurtherPassBut = (recheck: string | undefined): string => recheck === undefined ? NO_FURTHER_PASS :
  "No further review pass follows, with one exception to take first: if an open point is yours to fix " +
    '(stage-protocol-reviewer.md, "Your own points before the gate"), fix only those and request one re-check of ' +
    `your fixes with \`${recheck}\`, then follow its verdict's step instead. Otherwise run stage-completion ` +
    "verification, then ";
export function reviewVerdictNote(step: ReviewVerdictStep): string {
  switch (step.kind) {
    case "person-wrote":
      return `The person wrote since the review was requested: run \`${step.next}\` and follow its step together ` +
        "with what they said; if what they said answers the approval, record it with their words rather than " +
        "asking again.";
    case "next-pass":
      return "Another review pass follows: fix what its findings name (a review that did not finish names nothing " +
        `to fix), then request the next pass with \`${step.request}\` in this turn.`;
    case "unit":
      return `No further review pass follows: ${step.complete === undefined ? "" : `record this Unit's completion with \`${step.complete}\`, then `}` +
        `run \`${step.next}\` and follow the step it returns, in this turn.`;
    case "learnings":
      return `${noFurtherPassBut(step.recheck)}${step.summary ? "say the completion summary, then " : ""}take the learnings step ` +
        "(stage-protocol-learnings.md): when it has a question for the person, ask it and end the turn there. After " +
        `their answer, or now when it has none, run \`${step.report}\`, then \`${step.brief}\`, printing its output ` +
        "as the review brief, and ask the approval question.";
    case "gate":
      return `${noFurtherPassBut(step.recheck)}${step.summary ? "say the completion summary, then " : ""}run ` +
        `\`${step.report}\`, then \`${step.brief}\`, printing its output as the review brief, and ask the approval ` +
        "question in this turn.";
    case "reply-stands":
      return `${NO_FURTHER_PASS}record the person's reply at the "${step.stage}" gate, which still stands, without ` +
        `asking them again: if their message ${step.replies.map((reply) => `${reply.id} (sent ${reply.at})`).join(" or ")} ` +
        `approved it, run \`${step.approve}\`; if it asked for changes, run \`${step.reject}\`. Otherwise run ` +
        `\`${step.report}\`, then \`${step.brief}\`, printing its output as the review brief, and ask the approval ` +
        "question in this turn.";
  }
}

// How this stage's questions are answered (stage-protocol.md section 3, Step
// 2): the first stage with questions asks the person once; later stages reuse
// the recorded choice and say so. The branch was the protocol's to make on the
// field; it is the engine's here, and the agent gets the instruction.
const ANSWER_MODE_QUESTION = "I've created [N] questions at [the questions file]. How would you like to answer them?";
const ANSWER_MODE_WAYS: Record<"guide" | "file" | "chat", string> = {
  guide: "asking them here in batches (Guide me)",
  file: "letting them fill in the answers in the questions file (I'll edit the file)",
  chat: "discussing them freely and extracting the decisions (Chat)",
};
// Both variants belong to the stage's questions: the line comes right before
// the first of them, and a stage that puts none to the person (Code Generation,
// Build and Test, the deployment stages) gets no mode line at all. Whether a
// stage asks is the agent's call, so the condition rides with the instruction.
const ONLY_WITH_QUESTIONS = "Only if this stage puts questions to the person (with none to ask, say nothing about " +
  "how to answer), and right before the first of them";
export function answerModeNote(mode: StageAnswerMode, stage: string, logInvocation: string): string {
  if (mode.ask || mode.mode === null) {
    return `${ONLY_WITH_QUESTIONS}, ask the person once how they want to answer them, as one structured ` +
      `question: "${ANSWER_MODE_QUESTION}" with the choices Guide me (walk through each question interactively ` +
      "here), I'll edit the file (they fill in the answers in the file directly) and Chat (discuss freely; you " +
      `extract the decisions from the conversation). Record it with \`${logInvocation} decision --stage ${stage} ` +
      `--decision "How would you like to answer the questions?" --options "Guide me,I'll edit the file,Chat" ` +
      "--question-kind answer-mode` " +
      `before showing it, and their choice with \`${logInvocation} answer --stage ${stage} --details '<the option ` +
      "label>'` after (the one they picked, or the one you understood from their words; when their own words leave " +
      `the questions to you for the later stages too, "${ANSWER_MODE_LABELS.recommended}" with --later-stages, and ` +
      "for only this stage one of the three, each with --on-instruction --message <id>). Then say: " + mode.notice;
  }
  if (mode.mode === "recommended") {
    return `${ONLY_WITH_QUESTIONS}, take them the way they asked earlier, choosing for them: pick the answer you ` +
      "recommend for each from what they have said so far, write it into the questions file, and record them in one " +
      `\`${logInvocation} answer --stage ${stage} --details '<Q1: choice; Q2: choice>' --on-instruction\`, with no ` +
      "--message: the way they asked for stands behind it. Ask them the usual way only a question you cannot answer " +
      "from what they have said. Then, unless this stage asks for the summary confirmation (its summary shows them " +
      `your answers), say in one line: "${CHOOSE_FOR_ME_STAGE_LINE}" (when you asked some of them the usual way: ` +
      `"${CHOOSE_FOR_ME_SOME_LINE}").`;
  }
  return `${ONLY_WITH_QUESTIONS}, say: ${mode.notice} Then take them the way they chose earlier, ` +
    `${ANSWER_MODE_WAYS[mode.mode]}, with no mode question and nothing recorded for the mode.`;
}

// What the agent reads before the stage's work: the persona and knowledge files
// the engine already filtered for this topology (lead and supports inline, the
// lead alone on a mob, none when every agent is dispatched), then the stage
// file and the inputs that exist. The lead's persona usually rides in the step
// itself, so there is nothing to read before it. The note points at the step's
// own lists by meaning, not by field name and not by repeating them: a large
// step sits close to the transport cap, and a repeated list is what would push
// it over. `afterCheck` is how many files at the end of the list wait until
// the stage has checked that it applies: a stage that then skips never reads them.
export function contextNote(
  paths: readonly string[],
  consumes: readonly string[],
  leadCarried = false,
  afterCheck = 0,
): string {
  const inputs = consumes.length > 0 ? " and the inputs it names" : "";
  const lead = leadCarried ? "Work this stage as the lead whose persona this step carries. " : "";
  if (paths.length === 0) {
    return leadCarried
      ? `${lead}Read the stage file this step names${inputs}.`
      : `Read the stage file this step names${inputs}; the agents you dispatch load their own persona and knowledge.`;
  }
  const files = leadCarried ? "files" : "persona and knowledge files";
  if (afterCheck > 0 && afterCheck <= paths.length) {
    const first = paths.length - afterCheck;
    const head = first === 0
      ? `Before anything else, read the stage file this step names${inputs}`
      : first === 1
      ? "Before anything else, read the first file this step lists with your file tool and wait for the result. " +
        `Then read the stage file it names${inputs}`
      : `Before anything else, read the first ${first} ${files} this step lists, one at a time and in the order ` +
        `listed, with your file tool, and wait for each result. Then read the stage file it names${inputs}`;
    const rest = first === 0
      ? "the files this step lists"
      : afterCheck === 1 ? "the last file this step lists" : `the last ${afterCheck} files this step lists`;
    return `${lead}${head}, and check whether the work has anything for this stage to deploy or observe at all. If ` +
      "it plainly has nothing, report the stage skipped with the reason, as its steps say, and read none of the " +
      "files left on this step's list. " +
      `Otherwise read ${rest}, one at a time and in the order listed, with your file tool, and wait for each ` +
      "result before you go on with the stage, including any call on whether what is already there is enough.";
  }
  return `${lead}Before anything else, read the ${files} this step lists, one at a time and in the order ` +
    `listed, with your file tool, and wait for each result. Then read the stage file it names${inputs}.`;
}

// The segment a code knowledge base path carries in place of the repo when the
// work records several: one path per artifact, whatever the number of repos.
export const REPO_PLACEHOLDER = "{repo}";

function carriesRepoPlaceholder(o: Record<string, unknown>): boolean {
  const paths = (value: unknown): string[] => Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
  const absent = (value: unknown): string[] =>
    Array.isArray(value) ? value.flatMap((row) => isPlainObject(row) && typeof row.path === "string" ? [row.path] : []) : [];
  const wave = isPlainObject(o.wave) && Array.isArray(o.wave.entries) ? o.wave.entries.filter(isPlainObject) : [];
  return [
    ...paths(o.produces), ...paths(o.consumes), ...absent(o.consumes_absent),
    ...wave.flatMap((entry) => [...paths(entry.produces), ...paths(entry.consumes), ...absent(entry.consumes_absent)]),
  ].some((path) => path.includes(REPO_PLACEHOLDER));
}

// A path written once for every repo, as the person reads it.
function inputPathInWords(path: string): string {
  const at = path.indexOf(`/${REPO_PLACEHOLDER}/`);
  return at < 0 ? path : `${path.slice(at + REPO_PLACEHOLDER.length + 2)} in each repository's folder of ${path.slice(0, at)}/`;
}

// A declared input whose producer ran and still left no file: one line for the
// person, then the recovery protocol. Absence by design (a stage not on this
// plan) is not an event in their project and carries nothing.
export function inputsNote(paths: readonly string[]): string {
  return `Say to the person once: "Some inputs this stage usually reads are not here: ${paths.map(inputPathInWords).join(", ")}. ` +
    "I'll go on with what is here.\" Then follow stage-protocol-recovery.md for the gap.";
}

// Code Generation: the engine asks for Plan Approval itself (a plan-approval
// ask), so a stage step only ever says whether to plan or to build. The `next`
// it names is an isolated run's own when the plan state carries one.
// How the developer of a one-target build gets its brief on this install: a
// tool hands it over as it starts, or the conductor's message starts with it.
export function developerBriefSentence(unit: string | null, projectDir = runtimeProjectDir()): string {
  if (briefHandedByTool(projectDir)) {
    return "The developer gets the plan and its test instructions from AI-DLC as it starts: leave them out of its " +
      "message and do not retell them.";
  }
  const target = unit === null ? "--stage-level" : `--unit ${quoteCommandArgument(unit)}`;
  return `Start the developer's message with the output of \`${aidlcToolInvocation("testing-posture")} brief ${target}\`, ` +
    "word for word: it carries the plan and its test instructions.";
}

export function planNote(
  plan: { status: string; skipped?: true; notice?: string; next?: string; feedback?: string },
  invocation: string,
  brief?: string,
): string {
  const next = plan.next ?? `${invocation} next`;
  const handOver = brief === undefined ? "" : ` ${brief}`;
  switch (plan.status) {
    case "plan":
      // A Unit's build back at Code Generation after its home turned it down:
      // what the home said is what the plan is written for.
      if (plan.feedback) {
        return `${plan.feedback} Revise this plan and its test instructions for it (Code Generation Steps 1 and 2), then run \`` +
          next + "`: AI-DLC asks the person to approve the plan itself, never you.";
      }
      return "Write this plan and its test instructions (Code Generation Steps 1 and 2), then run `" + next +
        "`: AI-DLC asks the person to approve the plan itself, never you.";
    case "revise":
      return "The person asked for changes to this plan: revise the plan and its test instructions from their " +
        "words, then run `" + next + "`.";
    case "repair":
      return "Fix what the plan's note names, then run `" + next + "`.";
    default:
      return plan.skipped === true
        ? `Say to the person first: ${plan.notice ?? "Plan approval is off for this piece of work."} Then build from ` +
          `the plan as it is (Code Generation Step 4) without asking for approval, and report.${handOver}`
        : "The plan is approved: build it as it is (Code Generation Step 4), then report; never rewrite an approved " +
          `plan unless the person asks.${handOver}`;
  }
}

const OTHER_WORK_PATHS_SHOWN = 20;
const OTHER_WORKS_SHOWN = 5;

// Another piece of work under way in this same folder (a second chat on its own
// work) claims these files in its Units' source manifests: this build leaves
// them as they are, and its review raises nothing about them, unless its own
// plan changes one.
export function otherWorkNote(
  works: ReadonlyArray<{ work: string; record: string; paths: readonly string[] }>,
  reader: "build" | "review" = "build",
): string {
  const listed = works.slice(0, OTHER_WORKS_SHOWN).map(({ work, record, paths }) => {
    const shown = paths.slice(0, OTHER_WORK_PATHS_SHOWN).map((path) => `\`${path}\``).join(", ");
    const more = paths.length > OTHER_WORK_PATHS_SHOWN
      ? `, and ${paths.length - OTHER_WORK_PATHS_SHOWN} more, listed in its Units' source manifests under \`${record}/construction/\``
      : "";
    return `${work} (${shown}${more})`;
  });
  // The note stays bounded however many pieces of work there are.
  if (works.length > OTHER_WORKS_SHOWN) {
    listed.push(`and ${works.length - OTHER_WORKS_SHOWN} more, each listing its files in its Units' source manifests ` +
      "under its record's `construction/` folder");
  }
  return `${works.length === 1 ? "Another piece of work is" : "Other pieces of work are"} under way in this same folder, ` +
    `and these files are ${works.length === 1 ? "its" : "their"} own: ${listed.join("; ")}. ` +
    (reader === "build"
      ? "Leave them as they are unless this work's plan changes one of them."
      : "They are not this work's to review: raise no finding about one unless this work's plan changes it.");
}

// A dispatched topology: the lines every agent brief carries, ready to paste,
// so the agent copies a block instead of reading two fields into prose.
// `carried` are the step's notes about files to leave as they are; `reposHere`,
// where a team's build has each repository, comes right after the modules
// sentence, before the builder's own sentences, which a reviewer's brief may
// leave out.
export function briefNote(
  ceremony: Record<string, unknown>, modules: readonly string[], carried: readonly string[] = [], reposHere: string | null = null,
): string {
  const switches = CEREMONY_KEYS
    .filter((key) => typeof ceremony[key] === "string")
    .map((key) => `${CEREMONY_FIELDS[key]}: ${String(ceremony[key])}.`);
  return "Every agent brief for this stage carries these lines word for word: " +
    `${switches.join(" ")} Protocol modules: ${modules.length > 0 ? modules.join(", ") : "none"}.` +
    [reposHere, ...carried].filter((note) => note !== null).map((note) => ` ${note}`).join("");
}

// Both states are said: off left as an absence read as the ask on Kiro CLI,
// where the agent quoted the stage file's own "summary_confirmation: required"
// and ran the checkpoint twice on a bugfix (the plan-approval-off note has the
// same shape). Off is said as the step alone and names no setting: the agent
// reads the note aloud to people who never chose one. It is said only for a
// stage that asks questions: worded as if every stage had answers, it had
// opencode record an answer-mode question at a first Reverse Engineering scan,
// which asks none, and show the gate again on every reply.
// A Unit's question step before a wave writes no outputs, so off says the skip alone.
export function ceremonyNote(state: "on" | "off", questionsOnly = false): string {
  return state === "on"
    ? "After this stage's questions are answered and before writing anything, confirm the summary of the answers " +
      "with the person (stage-protocol-summary.md)."
    : questionsOnly
      ? "If this stage puts questions to the person, skip the stage file's Consolidated Summary step and record " +
        "nothing for it."
      : "If this stage puts questions to the person, write the stage's outputs once their answers are in the " +
        "questions file; skip the stage file's Consolidated Summary step and record nothing for it.";
}

// --- The numbered rendering of a question ---
//
// A harness that shows prose (Kiro CLI, Kiro IDE, Cursor, opencode, Copilot)
// numbers the options and ends with Other and a reply hint. The engine owns
// the numbers: a reply of "2" is read against this order, and the agent
// renders nothing of its own. One builder, so every question has one shape.
// Engine questions answered by running the picked choice's command.
const COMMAND_CHOICE_ASKS = new Set(["construction-staffing", "repo-scope", "units-repos", "unit-plan-change", "repos-manifest", "unit-take", "unit-push", "unit-amend", "unit-signoff", "unit-turned-down", "unit-lead-change", "unit-propose", "unit-move-onto", "unit-main-moved", "unit-to-fork", "unit-clone", "lead-plan-change", "intent-delete"]);

export interface AskChoice {
  label: string;
  /** One line after the label, as the person sees it. */
  detail?: string;
  /** The command that answers the question when this choice is picked; absent when the pick needs one more answer. */
  command?: string;
}
const DASH = "-";
export const OTHER_OPTION_LINE = `**Other** ${DASH} describe what you want instead`;
export const NUMBERED_REPLY_HINT = "Reply with a number (or just tell me).";
export function numberedOptionLine(index: number, label: string, detail?: string): string {
  return `${index + 1}. **${label}**${detail ? ` ${DASH} ${detail}` : ""}`;
}
export function numberedProseQuestion(prompt: string, options: readonly Pick<AskChoice, "label" | "detail">[]): string {
  const lines = options.map((option, index) => numberedOptionLine(index, option.label, option.detail));
  return `${prompt}\n\n${[...lines, `${options.length + 1}. ${OTHER_OPTION_LINE}`].join("\n")}\n\n${NUMBERED_REPLY_HINT}`;
}

// A fixed label the engine puts on a command line (a plan question's choice):
// double-quoted when the label holds nothing a shell reads inside double quotes,
// which bash, zsh, PowerShell and cmd.exe all group the same way; POSIX
// single quotes otherwise. The POSIX splice for an apostrophe ('"'"') reaches a
// program as three arguments through PowerShell, and "I'll edit the files" has one.
export function fixedLabelArg(label: string): string {
  return readsAlikeInDoubleQuotes(label) ? `"${label}"` : shellArg(label);
}

// The choices of an engine question, from the routes it already carries. The
// routing question's come from its emit site, which knows its option order.
function askChoices(d: Record<string, unknown>, invocation: string, logInvocation: string): AskChoice[] | null {
  const rows = (field: string): Array<Record<string, unknown>> =>
    Array.isArray(d[field]) ? (d[field] as unknown[]).filter(isPlainObject) : [];
  const strings = (field: string): string[] =>
    Array.isArray(d[field]) ? (d[field] as unknown[]).filter((v): v is string => typeof v === "string") : [];
  const command = (field: string): string | undefined => typeof d[field] === "string" ? d[field] as string : undefined;
  switch (d.ask_type) {
    case "compose-offer":
      return [
        { label: "Tailor a plan to this task", command: command("compose_command") },
        ...rows("scope_commands").map((row) => ({
          label: `The ${String(row.scope)} plan`,
          ...(typeof row.stages === "string" ? { detail: row.stages } : {}),
          command: typeof row.command === "string" ? row.command : undefined,
        })),
      ];
    case "intent-pick":
      return strings("available_intents").map((selector) => ({
        label: selector,
        command: rows("select_commands").find((row) => row.selector === selector)?.command as string | undefined,
      }));
    // Not picking the Unit up is a choice of its own: the person's park leaves it
    // paused with the work saved, and the question comes back when they return.
    case "unit-paused":
      return [
        { label: "Resume", detail: "Pick up from where it paused", command: command("resume_command") },
        {
          label: "Stop here for now",
          detail: "We stop here with everything saved; it stays paused until you pick it up",
          command: `${invocation} park --person-asked`,
        },
      ];
    case "project-type":
      return [
        { label: "Yes, it is existing code to work on", command: command("existing_code_command") },
        { label: "No, it is a new project", command: command("new_project_command") },
      ];
    case "plan-approval": {
      const plan = isPlainObject(d.plan_approval) ? d.plan_approval : {};
      return (Array.isArray(plan.choices) ? plan.choices : []).filter((c): c is string => typeof c === "string").map((label) => ({
        label,
        command: `${logInvocation} answer --stage code-generation --checkpoint plan-approval --details ${fixedLabelArg(label)}`,
      }));
    }
    case "guard-recovery":
      return rows("remedies")
        .filter((remedy) => remedy.executableNow === true)
        .map((remedy) => ({
          label: typeof remedy.label === "string" ? remedy.label : String(remedy.op),
          ...(typeof remedy.description === "string" ? { detail: remedy.description } : {}),
          command: `${logInvocation} answer --stage ${shellArg(String(d.stage))} --checkpoint guard-recovery --details ` +
            shellArg(String(remedy.op)),
        }));
    case "unit-claim":
      return strings("claimable_units").map((unit) => ({ label: unit, command: `${invocation} next --claim ${shellArg(unit)}` }));
    case "legacy-plan-approval-recovery": {
      const label = String(d.recovery_choice ?? "Recover Plan Approval");
      return [{
        label,
        command: `${logInvocation} answer --stage code-generation --checkpoint plan-approval --details ${fixedLabelArg(label)}`,
      }];
    }
    default:
      return null;
  }
}

// The prompt above the options: the question, and for a plan question each
// plan's summary and path, so the person decides from the rendering alone.
function askPrompt(d: Record<string, unknown>): string {
  const question = String(d.question ?? "");
  if (d.ask_type !== "plan-approval" || !isPlainObject(d.plan_approval)) return question;
  const plan = d.plan_approval;
  const targets = Array.isArray(plan.targets) ? plan.targets.filter(isPlainObject) : [];
  const blocks = targets.map((target) => {
    const unit = typeof target.unit === "string" ? `Unit ${target.unit}: ` : "";
    const summary = Array.isArray(target.summary) ? target.summary.filter((s): s is string => typeof s === "string") : [];
    return [`${unit}the plan is at ${String(target.plan_path ?? "")}`, ...summary.map((line) => `- ${line}`)].join("\n");
  });
  const note = typeof plan.note === "string" && plan.note.length > 0 ? [plan.note] : [];
  return [question, ...blocks, ...note].join("\n\n");
}

/** Every field name a directive, or one of its nested records, may carry. */
export function knownDirectiveFieldNames(): string[] {
  const names = new Set<string>();
  for (const fields of Object.values(KNOWN_FIELDS_BY_KIND)) for (const field of fields) names.add(field);
  for (const field of ["mode", "ask", "reused_from", "notice", "status", "skipped", "feedback", "targets", "plan_path",
    "instructions_path", "questions_path", "summary", "editing", "selector", "name", "scope", "stages", "label", "detail",
    "command", "op", "description", "action", "interaction", "operation", "executableNow", "requiresHuman",
    "expected", "path", "text", "warning", "earliest_affected_stage", "answered", "replies", "offer_autonomy",
    "iteration", "execution", "autonomy", "human_completion_required", "completion_only"]) names.add(field);
  return [...names];
}

// Whether a stage step runs its body here: a gate shown again, a settled swarm,
// a Unit or batch checkpoint and a team gate are handled without it, and a wave
// hands the body to its builders. Notes about the body ride only when it runs.
export function bodyRuns(d: Record<string, unknown>): boolean {
  if (d.gate_only === true || d.swarm_settled === true || typeof d.unit_record_step === "string") return false;
  if ("construction_checkpoint" in d || "swarm_checkpoint" in d || "unit_gate" in d || "wave" in d) return false;
  return (d.construction_policy as { completion_only?: boolean } | undefined)?.completion_only !== true;
}

// The notes for one emitted directive. `invocation` is how this install runs
// the orchestrate tool. A rules part carries none: its run-stage repeats the
// advisory and the notices, and they are said from there, once.
// `changeNoticesFollowUps` are the agent's own sentences for lines this
// directive carries (the command a yes to a switch line runs), after
// CHANGE_NOTICES_NOTE, so they never ride in a line the person hears.
export function withAgentNotes<T extends object>(
  directive: T,
  invocation: string,
  logInvocation = invocation.replace(/aidlc-orchestrate\.ts$/, "aidlc-log.ts").replace(/ orchestrate$/, " log"),
  boltInvocation = invocation.replace(/aidlc-orchestrate\.ts$/, "aidlc-bolt.ts").replace(/ orchestrate$/, " bolt"),
  changeNoticesFollowUps: readonly string[] = [],
  reposHere: string | null = null,
): T {
  const d = directive as Record<string, unknown>;
  if (d.kind === "load-steering") return directive;
  const notes: Record<string, unknown> = {};
  if (d.stage_validity !== undefined) {
    const stage = (d.stage_validity as { earliest_affected_stage?: unknown }).earliest_affected_stage;
    notes.stage_validity_note = stageValidityNote(invocation, typeof stage === "string" ? stage : null);
  }
  if (Array.isArray(d.change_notices) && d.change_notices.length > 0) {
    notes.change_notices_note = [CHANGE_NOTICES_NOTE, ...new Set(changeNoticesFollowUps)].join(" ");
  }
  if (d.offer_note === undefined) {
    const step = offerStep(JSON.stringify([d.message, d.change_notices, d.question, d.choices, d.remedies, d.detail]));
    if (step !== null) notes.offer_note = step;
  }
  if (d.kind === "ask" && d.agent_work !== true) {
    if (!Array.isArray(d.choices)) {
      const choices = askChoices(d, invocation, logInvocation);
      if (choices !== null) notes.choices = choices;
    }
    const choices = (notes.choices ?? d.choices) as AskChoice[] | undefined;
    notes.question_note = d.ask_type === "plan-approval"
      ? planApprovalQuestionNote(
        invocation, logInvocation,
        isPlainObject(d.plan_approval) && typeof d.plan_approval.next === "string" ? d.plan_approval.next : undefined,
      )
      : d.ask_type === "scope-confirm"
      ? planOfferQuestionNote(invocation)
      : d.ask_type === "new-work-routing" && Array.isArray(d.available_intents)
      ? routingRecordsQuestionNote(invocation)
      : d.ask_type === "repo-scope"
      ? repoScopeQuestionNote(invocation)
      : d.ask_type === "team-handover" && Array.isArray(d.handovers) && d.handovers.includes("join")
      ? `${questionNote(invocation, choices?.length === 1)} ${TEAM_NAME_NOTE}`
      : d.ask_type === "unit-amend"
      ? unitAmendQuestionNote(invocation)
      : d.ask_type === "unit-lead-change"
      ? unitLeadChangeQuestionNote(invocation, String(d.unit), String(d.copy_file), String(d.lead_file))
      : d.ask_type === "unit-take"
      ? `${questionNote(invocation, choices?.length === 1)} ${TAKE_SPACE_NOTE}${carryOnNote(d.carry_on as CarryOnCommand[] | undefined)}`
      : typeof d.commit_message_file === "string"
      ? `${questionNote(invocation, choices?.length === 1)} ${commitMessageNote(d.ask_type === "unit-push" ? "push choice" : "choice")}`
      : d.ask_type === "intent-delete"
      ? "When their reply picks Delete it (its number, its words, or their own words for it), run its command and act on the step it returns. " +
        "When it picks Not now, say that nothing was deleted, and stop: run nothing, and do not run `next`."
      : d.ask_type === "unit-signoff"
      ? questionNote(invocation, choices?.length === 1) + " Their words sign it off: when they do, write them, as they typed them, to the file signoff_command names with your file tool, never a shell, and run it; anything else leaves it waiting."
      : questionNote(invocation, choices?.length === 1);
    if (typeof d.numbered_prose_question !== "string") {
      // A question with no options (a guard that has no way on) is said as it is.
      if (choices !== undefined) notes.numbered_prose_question = choices.length > 0 ? numberedProseQuestion(askPrompt(d), choices) : askPrompt(d);
    }
  }
  if ((d.kind === "ask" || d.kind === "run-stage") && isPlainObject(d.repo_facts)) {
    notes.estimate_note = repoEstimateNote(d.repo_facts as unknown as RepoFacts, d.kind === "ask");
  }
  if (d.kind === "run-stage" && typeof d.stage_file === "string") {
    const modules = Array.isArray(d.protocol_modules)
      ? d.protocol_modules.filter((module): module is string =>
        typeof module === "string" && (VALID_PROTOCOL_MODULES as readonly string[]).includes(module))
      : [];
    const note = protocolNote(d.stage_file, modules);
    if (note !== null) notes.protocol_note = note;
    if (bodyRuns(d)) {
      const paths = Array.isArray(d.inline_context_paths) ? d.inline_context_paths.filter((p): p is string => typeof p === "string") : [];
      const consumes = Array.isArray(d.consumes) ? d.consumes.filter((p): p is string => typeof p === "string") : [];
      const afterCheck = typeof d.inline_context_after_check === "number" ? d.inline_context_after_check : 0;
      notes.context_note = contextNote(paths, consumes, isPlainObject(d.lead_persona), afterCheck);
      if (isPlainObject(d.ceremony) && (d.ceremony.summary_confirmation === "on" || d.ceremony.summary_confirmation === "off")) {
        notes.ceremony_note = ceremonyNote(d.ceremony.summary_confirmation, d.questions_only === true);
      }
      if (isPlainObject(d.answer_mode) && typeof d.stage === "string") {
        notes.answer_mode_note = answerModeNote(d.answer_mode as unknown as StageAnswerMode, d.stage, logInvocation);
      }
      const gaps = Array.isArray(d.consumes_absent)
        ? d.consumes_absent.filter(isPlainObject).filter((row) => row.expected === false && typeof row.path === "string")
          .map((row) => row.path as string)
        : [];
      if (gaps.length > 0) notes.inputs_note = inputsNote(gaps);
      if (isPlainObject(d.plan_approval) && typeof d.plan_approval.status === "string") {
        notes.plan_note = planNote(
          d.plan_approval as { status: string; skipped?: true; notice?: string; next?: string; feedback?: string },
          invocation,
          d.stage === "code-generation" ? developerBriefSentence(typeof d.unit === "string" ? d.unit : null) : undefined,
        );
      }
    }
    const dispatched = d.mode === "subagent" || d.mode === "pipeline" || d.mode === "mob" || "wave" in d;
    if (dispatched && isPlainObject(d.ceremony)) {
      const carried = [d.other_work_note, d.brought_files_note].filter((note): note is string => typeof note === "string");
      notes.brief_note = briefNote(d.ceremony, modules, carried, reposHere);
    }
  }
  if (
    d.kind === "run-stage" &&
    (d.construction_policy as { offer_autonomy?: unknown } | undefined)?.offer_autonomy === true
  ) {
    notes.construction_policy_note = autonomyChoiceNote(boltInvocation);
  }
  if (d.kind === "run-stage") {
    const checkpoint = d.construction_checkpoint as { command_authorized?: unknown; verification_command?: unknown } | undefined;
    if (checkpoint?.command_authorized === false) {
      const stateInvocation = invocation.replace(/aidlc-orchestrate\.ts$/, "aidlc-state.ts").replace(/ orchestrate$/, " state");
      // Unauthorized, a command the step names is approved on the record but not in this copy.
      const elsewhere = typeof checkpoint.verification_command === "string" ? checkpoint.verification_command : undefined;
      notes.gate_note = verificationCommandRecovery(typeof d.stage === "string" ? d.stage : undefined, logInvocation, stateInvocation, elsewhere);
    } else if (d.gate === GATE_UNRESOLVED) {
      notes.gate_note = unresolvedGateNote(invocation);
    } else if (typeof d.unit_record_step === "string") {
      notes.gate_note = d.unit_record_step;
    } else if (showsGateAgain(d)) {
      notes.gate_note = gateOnlyNote();
    } else if (d.questions_only === true && typeof d.unit === "string") {
      notes.gate_note = unitQuestionsNote(d.unit, invocation);
    } else if (
      d.gate === false && typeof d.unit === "string" &&
      ![
        "construction_checkpoint", "swarm_checkpoint", "unit_gate", "wave", "swarm_settled", "single",
      ].some((field) => field in d) &&
      (d.construction_policy as { completion_only?: boolean } | undefined)?.completion_only !== true
    ) {
      notes.gate_note = unitStepNote(invocation);
    }
  }
  // The answer mode reaches the agent as its note alone: handed the object the
  // note was made from too, the agent read its fields aloud on Kiro CLI ("The
  // answer mode needs to be asked (answer_mode.ask: true)").
  if (d.kind === "run-stage" && "answer_mode" in d) {
    const { answer_mode: _resolved, ...step } = d;
    return { ...step, ...notes } as T;
  }
  return Object.keys(notes).length > 0 ? { ...directive, ...notes } : directive;
}

// --- Validator ---

// validateDirective — runtime schema check on a parsed object. Returns a
// ValidationResult union (mirrors validateStageFrontmatter): { valid:true, data }
// or { valid:false, errors[] }. Collects every field-level error rather than
// throwing on the first, so a caller (engine emit-time check, conductor
// receipt check, the t113 test) sees the full list.
export function validateDirective(obj: unknown): ValidationResult {
  // Rule 1: shape. Must be a plain object. If not, return a single error — we
  // can't collect field-level errors on a non-object. Matches stage-schema's
  // "expected object, got <x>" wording exactly.
  if (!isPlainObject(obj)) {
    const actual =
      obj === null ? "null" : Array.isArray(obj) ? "array" : typeof obj;
    return { valid: false, errors: [`expected object, got ${actual}`] };
  }

  const o = obj;
  const errors: string[] = [];

  // Rule 2: kind discriminator. Must be present and a string, and one of the 8.
  if (!("kind" in o) || typeof o.kind !== "string") {
    errors.push("missing or non-string required field: kind");
    return { valid: false, errors };
  }
  if (!(VALID_KINDS as readonly string[]).includes(o.kind)) {
    errors.push(
      `unknown kind: "${o.kind}" (expected one of ${VALID_KINDS.join(" | ")})`,
    );
    return { valid: false, errors };
  }
  const kind = o.kind as DirectiveKind;

  // Rule 3: unknown keys — any key not in this kind's allowed set.
  const known = new Set<string>(KNOWN_FIELDS_BY_KIND[kind]);
  for (const key of Object.keys(o)) {
    if (!known.has(key)) {
      errors.push(`${kind}: unknown key: ${key}`);
    }
  }

  // Rule 3b: narration is legal on every kind, so it is type-checked once here
  // rather than in each of the eleven switch arms. Optional: absent is the normal
  // case and never an error; present-but-not-a-string is, because the conductor
  // would otherwise be handed a non-sentence to speak.
  checkOptionalString(o, NARRATION_FIELD, kind, errors);
  checkOptionalStageValidity(o, kind, errors);
  checkOptionalStringArray(o, CHANGE_NOTICES_FIELD, kind, errors);
  checkAgentNote(o, STAGE_VALIDITY_NOTE_FIELD, STAGE_VALIDITY_FIELD in o, kind, errors);
  checkAgentNote(
    o, CHANGE_NOTICES_NOTE_FIELD,
    Array.isArray(o[CHANGE_NOTICES_FIELD]) && o[CHANGE_NOTICES_FIELD].length > 0, kind, errors,
  );
  checkAgentNote(o, OFFER_NOTE_FIELD, true, kind, errors);
  checkAgentNote(o, "question_note", true, kind, errors);
  checkOptionalRepoFacts(o, kind, errors);
  checkAgentNote(o, "estimate_note", "repo_facts" in o, kind, errors);
  checkAgentNote(o, "document_note", true, kind, errors);
  checkAgentNote(o, "gate_note", true, kind, errors);
  checkAgentNote(o, "protocol_note", true, kind, errors);
  checkAgentNote(o, "construction_policy_note", true, kind, errors);
  checkAgentNote(o, "answer_mode_note", "stage_file" in o, kind, errors);
  checkAgentNote(o, "context_note", "stage_file" in o, kind, errors);
  checkAgentNote(o, "brief_note", "stage_file" in o, kind, errors);
  checkAgentNote(o, "ceremony_note", "stage_file" in o, kind, errors);
  checkAgentNote(o, "inputs_note", Array.isArray(o.consumes_absent) && o.consumes_absent.length > 0, kind, errors);
  checkAgentNote(o, "plan_note", "plan_approval" in o, kind, errors);
  checkAgentNote(o, "other_work_note", "stage_file" in o, kind, errors);
  checkAgentNote(o, "brought_files_note", "stage_file" in o, kind, errors);

  // Rule 4-6: per-kind required-field presence + type checks, with specific,
  // kind-aware messages.
  switch (kind) {
    case "load-steering":
      checkString(o, "stage", kind, errors);
      checkString(o, "bundle", kind, errors);
      checkPositiveInteger(o, "part", kind, errors);
      checkPositiveInteger(o, "parts", kind, errors);
      checkString(o, "receipt", kind, errors);
      checkString(o, "next", kind, errors);
      for (const field of ["receipt", "next"] as const) {
        if (typeof o[field] === "string" && o[field].length === 0) {
          errors.push(`${kind}: ${field} must not be empty`);
        }
      }
      checkPathTextArray(o, "rules_content", kind, errors);
      checkOptionalString(o, "conductor_persona", kind, errors);
      if (
        typeof o.part === "number" &&
        typeof o.parts === "number" &&
        Number.isInteger(o.part) &&
        Number.isInteger(o.parts) &&
        o.part > o.parts
      ) {
        errors.push(`${kind}: part must be less than or equal to parts`);
      }
      break;
    case "run-stage":
      checkRunStageShared(o, kind, errors);
      checkOptionalBoolean(o, "single", kind, errors);
      checkOptionalLevel(o, "depth", kind, errors);
      checkOptionalLevel(o, "test_strategy", kind, errors);
      checkOptionalWave(o, "wave", kind, errors);
      checkOptionalCodeGenerationPlanState(o, kind, errors);
      break;
    case "dispatch-subagent":
      checkRunStageShared(o, kind, errors);
      checkString(o, "worker", kind, errors);
      break;
    case "invoke-swarm":
      checkStringArray(o, "units", kind, errors);
      checkOptionalPositiveInteger(o, "batch", kind, errors);
      checkOptionalTrue(o, "resume_existing", kind, errors);
      checkOptionalString(o, "stage", kind, errors);
      checkOptionalString(o, "stage_file", kind, errors);
      checkOptionalString(o, "reviewer", kind, errors);
      checkOptionalString(o, "review_artifact", kind, errors);
      checkOptionalPositiveInteger(o, "reviewer_max_iterations", kind, errors);
      checkOptionalString(o, "review_class", kind, errors);
      checkEnum(o, "review_class", VALID_REVIEW_CLASSES, kind, errors);
      if ("review_class" in o && typeof o.reviewer !== "string") {
        errors.push(`${kind}: review_class requires reviewer`);
      }
      if (
        typeof o.reviewer === "string" &&
        typeof o.review_artifact !== "string"
      ) {
        errors.push(`${kind}: reviewer requires review_artifact`);
      }
      if (
        "review_artifact" in o &&
        typeof o.review_artifact === "string" &&
        typeof o.reviewer !== "string"
      ) {
        errors.push(`${kind}: review_artifact requires reviewer`);
      }
      checkOptionalProtocolModules(o, kind, errors);
      checkOptionalString(o, "repo", kind, errors);
      checkOptionalLegacyPlanApprovalChoices(o, kind, errors);
      checkOptionalCodeGenerationPlanState(o, kind, errors);
      checkOptionalBoolean(o, "verification_command_authorized", kind, errors);
      break;
    case "present-gate":
      checkString(o, "stage", kind, errors);
      checkString(o, "phase", kind, errors);
      checkString(o, "memory_path", kind, errors);
      break;
    case "ask": {
      checkString(o, "question", kind, errors);
      checkOptionalQuestionId(o, kind, errors);
      checkString(o, "ask_type", kind, errors);
      checkString(o, "response_route", kind, errors);
      checkOptionalString(o, "confirm_command", kind, errors);
      checkOptionalString(o, "compose_command", kind, errors);
      checkOptionalString(o, "stage", kind, errors);
      checkOptionalString(o, "unit", kind, errors);
      checkOptionalString(o, "resume_command", kind, errors);
      checkOptionalString(o, "new_intent_command", kind, errors);
      checkOptionalString(o, "continue_command", kind, errors);
      checkOptionalString(o, "new_work_description", kind, errors);
      checkOptionalString(o, "proposed_scope", kind, errors);
      checkOptionalStringArray(o, "available_intents", kind, errors);
      checkOptionalString(o, "numbered_prose_question", kind, errors);
      checkChoices(o, kind, errors, o.ask_type === "scope-confirm" || o.ask_type === "team-handover" || o.ask_type === "ai-dlc-update" || COMMAND_CHOICE_ASKS.has(String(o.ask_type)));
      checkOptionalString(o, "recovery_choice", kind, errors);
      checkOptionalString(o, "existing_code_command", kind, errors);
      checkOptionalString(o, "new_project_command", kind, errors);
      if (
        typeof o.ask_type === "string" &&
        ![
          "scope-confirm",
          "compose-offer",
          "intent-pick",
          "unit-paused",
          "new-work-routing",
          "unit-claim",
          "legacy-plan-approval-recovery",
          "guard-recovery",
          "plan-approval",
          "project-type",
          ...COMMAND_CHOICE_ASKS,
          "team-handover",
          "ai-dlc-update",
        ].includes(o.ask_type)
      ) {
        errors.push(
          `${kind}: ask_type must be one of scope-confirm | compose-offer | intent-pick | unit-paused | new-work-routing | unit-claim | legacy-plan-approval-recovery | guard-recovery | plan-approval | project-type | ${[...COMMAND_CHOICE_ASKS, "team-handover", "ai-dlc-update"].join(" | ")}, got ${String(o.ask_type)}`,
        );
      }
      if ("plan_approval" in o && o.ask_type !== "plan-approval") {
        errors.push(`${kind}: plan_approval requires ask_type "plan-approval"`);
      }
      const askPayloadFields = [
        "confirm_command",
        "compose_command",
        "scope_commands",
        "select_commands",
        "reshape_commands",
        "stage",
        "unit",
        "resume_command",
        "new_intent_command",
        "continue_command",
        "new_work_description",
        "proposed_scope",
        "available_intents",
        "claimable_units",
        "claimed_units",
        "waiting_units",
        "recovery_choice",
        "reason_codes",
        "remedies",
        "state_signature",
        "agent_work",
        "detail",
        "existing_code_command",
        "new_project_command",
        "handovers",
        "amend_command",
        "signoff_command",
        "commit_message_file",
        "copy_file",
        "lead_file",
      ] as const;
      const rejectUnexpected = (
        askType: string,
        allowed: Readonly<Record<string, true>>,
      ): void => {
        for (const field of askPayloadFields) {
          if (field in o && allowed[field] !== true) {
            errors.push(`${kind}: ${field} is not valid for ${askType}`);
          }
        }
      };
      if (o.ask_type === "scope-confirm") {
        if (o.response_route !== "next") {
          errors.push(`${kind}: scope-confirm response_route must be "next"`);
        }
        checkString(o, "proposed_scope", kind, errors);
        checkString(o, "confirm_command", kind, errors);
        checkString(o, "compose_command", kind, errors);
        checkCommandRows(o, "scope_commands", "scope", kind, errors, ["stages"]);
        rejectUnexpected(
          "scope-confirm",
          {
            proposed_scope: true,
            confirm_command: true,
            compose_command: true,
            scope_commands: true,
            choices: true,
          },
        );
      } else if (o.ask_type === "compose-offer") {
        if (o.response_route !== "next") {
          errors.push(`${kind}: compose-offer response_route must be "next"`);
        }
        checkString(o, "compose_command", kind, errors);
        checkCommandRows(o, "scope_commands", "scope", kind, errors, ["stages"]);
        rejectUnexpected(
          "compose-offer",
          {
            compose_command: true,
            scope_commands: true,
          },
        );
      } else if (o.ask_type === "intent-pick") {
        if (o.response_route !== "next") {
          errors.push(`${kind}: intent-pick response_route must be "next"`);
        }
        checkStringArray(o, "available_intents", kind, errors);
        checkSelectCommands(o, kind, errors);
        rejectUnexpected(
          "intent-pick",
          { available_intents: true, select_commands: true },
        );
      } else if (o.ask_type === "unit-paused") {
        if (o.response_route !== "command") {
          errors.push(`${kind}: unit-paused response_route must be "command"`);
        }
        checkString(o, "stage", kind, errors);
        checkString(o, "unit", kind, errors);
        checkString(o, "resume_command", kind, errors);
        rejectUnexpected(
          "unit-paused",
          { stage: true, unit: true, resume_command: true },
        );
      } else if (o.ask_type === "project-type") {
        if (o.response_route !== "command") {
          errors.push(`${kind}: project-type response_route must be "command"`);
        }
        checkString(o, "existing_code_command", kind, errors);
        checkString(o, "new_project_command", kind, errors);
        rejectUnexpected(
          "project-type",
          { existing_code_command: true, new_project_command: true },
        );
      } else if (o.ask_type === "team-handover") {
        if (o.response_route !== "command") {
          errors.push(`${kind}: team-handover response_route must be "command"`);
        }
        const handovers = o.handovers;
        if (
          !Array.isArray(handovers) || handovers.length === 0 ||
          !handovers.every((entry) => (TEAM_HANDOVERS as readonly string[]).includes(entry as string))
        ) {
          errors.push(`${kind}: team-handover handovers must list ${TEAM_HANDOVERS.slice(0, -1).join(", ")} or ${TEAM_HANDOVERS.at(-1)}`);
        }
        checkOptionalString(o, "unit", kind, errors);
        checkOptionalString(o, "commit_message_file", kind, errors);
        rejectUnexpected("team-handover", { handovers: true, unit: true, commit_message_file: true });
      } else if (o.ask_type === "ai-dlc-update") {
        if (o.response_route !== "command") {
          errors.push(`${kind}: ai-dlc-update response_route must be "command"`);
        }
        rejectUnexpected("ai-dlc-update", {});
      } else if (COMMAND_CHOICE_ASKS.has(String(o.ask_type))) {
        if (o.response_route !== "command") {
          errors.push(`${kind}: ${o.ask_type} response_route must be "command"`);
        }
        const commandField = o.ask_type === "unit-amend" ? "amend_command"
          : o.ask_type === "unit-signoff" ? "signoff_command"
          : null;
        if (commandField !== null) checkString(o, commandField, kind, errors);
        // The asks whose question ends in a commit AI-DLC makes for the person.
        const committing = o.ask_type === "unit-push" || o.ask_type === "repos-manifest" || o.ask_type === "unit-to-fork";
        if (committing && o.commit_message_file !== undefined) checkString(o, "commit_message_file", kind, errors);
        const comparing = o.ask_type === "unit-lead-change";
        if (comparing) for (const field of ["unit", "copy_file", "lead_file"]) checkString(o, field, kind, errors);
        rejectUnexpected(String(o.ask_type), {
          ...(commandField !== null ? { [commandField]: true } : {}),
          ...(committing ? { commit_message_file: true } : {}),
          ...(comparing ? { unit: true, copy_file: true, lead_file: true } : {}),
        });
      } else if (o.ask_type === "new-work-routing") {
        if (o.response_route !== "next") {
          errors.push(`${kind}: new-work-routing response_route must be "next"`);
        }
        checkString(o, "new_work_description", kind, errors);
        checkString(o, "proposed_scope", kind, errors);
        checkString(o, "numbered_prose_question", kind, errors);
        checkString(o, "new_intent_command", kind, errors);
        checkCommandRows(o, "scope_commands", "scope", kind, errors, ["stages"]);
        checkString(o, "compose_command", kind, errors);
        if ("available_intents" in o || "select_commands" in o || "reshape_commands" in o) {
          checkStringArray(o, "available_intents", kind, errors);
          checkSelectCommands(o, kind, errors, ["name"]);
          checkCommandRows(o, "reshape_commands", "selector", kind, errors, ["name"]);
        }
        rejectUnexpected(
          "new-work-routing",
          {
            new_work_description: true,
            proposed_scope: true,
            available_intents: true,
            select_commands: true,
            reshape_commands: true,
            numbered_prose_question: true,
            new_intent_command: true,
            scope_commands: true,
            compose_command: true,
            continue_command: true,
          },
        );
      } else if (o.ask_type === "unit-claim") {
        if (o.response_route !== "claim") {
          errors.push(`${kind}: unit-claim response_route must be "claim"`);
        }
        checkStringArray(o, "claimable_units", kind, errors);
        checkUnitClaimRows(o, "claimed_units", "holder", kind, errors);
        checkUnitClaimRows(o, "waiting_units", "blocked_by", kind, errors);
        rejectUnexpected(
          "unit-claim",
          { claimable_units: true, claimed_units: true, waiting_units: true },
        );
      } else if (o.ask_type === "legacy-plan-approval-recovery") {
        if (o.response_route !== "next") {
          errors.push(
            `${kind}: legacy-plan-approval-recovery response_route must be "next"`,
          );
        }
        if (o.recovery_choice !== "Recover Plan Approval") {
          errors.push(
            `${kind}: legacy-plan-approval-recovery recovery_choice must be "Recover Plan Approval"`,
          );
        }
        rejectUnexpected(
          "legacy-plan-approval-recovery",
          { recovery_choice: true },
        );
      } else if (o.ask_type === "plan-approval") {
        if (o.response_route !== "next") {
          errors.push(`${kind}: plan-approval response_route must be "next"`);
        }
        if (o.stage !== "code-generation") {
          errors.push(`${kind}: plan-approval stage must be "code-generation"`);
        }
        checkOptionalString(o, "unit", kind, errors);
        checkPlanApprovalAskContent(o, kind, errors);
        rejectUnexpected("plan-approval", { stage: true, unit: true });
      } else if (o.ask_type === "guard-recovery") {
        if (o.response_route !== "execute-remedy") {
          errors.push(
            `${kind}: guard-recovery response_route must be "execute-remedy"`,
          );
        }
        checkString(o, "stage", kind, errors);
        checkOptionalString(o, "unit", kind, errors);
        checkStringArray(o, "reason_codes", kind, errors);
        checkOptionalString(o, "detail", kind, errors);
        if ("agent_work" in o && o.agent_work !== true) {
          errors.push(`${kind}: guard-recovery agent_work must be true when present`);
        }
        checkGuardRemedies(o, kind, errors);
        rejectUnexpected(
          "guard-recovery",
          {
            stage: true,
            unit: true,
            reason_codes: true,
            remedies: true,
            state_signature: true,
            agent_work: true,
            detail: true,
          },
        );
      }
      break;
    }
    case "print":
      checkString(o, "message", kind, errors);
      checkOptionalTrue(o, "ends_turn", kind, errors);
      checkOptionalNullableString(o, "next_stage", kind, errors);
      checkOptionalRevisionCycle(o, kind, errors);
      checkOptionalQuestionId(o, kind, errors);
      if (o.board_note !== undefined) checkString(o, "board_note", kind, errors);
      if (o.offers !== undefined && !Array.isArray(o.offers)) errors.push(`${kind}: offers must be an array`);
      if (o.commit_message_file !== undefined) checkString(o, "commit_message_file", kind, errors);
      break;
    case "error":
      checkString(o, "message", kind, errors);
      break;
    case "done":
      checkString(o, "reason", kind, errors);
      checkOptionalTrue(o, "workflow_continues", kind, errors);
      if (o.done_note !== undefined) checkString(o, "done_note", kind, errors);
      break;
    case "parked":
      checkString(o, "reason", kind, errors);
      checkString(o, "stage", kind, errors);
      break;
    case "notice":
      checkString(o, "message", kind, errors);
      checkOptionalString(o, "unit", kind, errors);
      break;
    // No default: the union is exhaustive — every member of DirectiveKind has a
    // case above. TS flags a missing case at compile time if a kind is added.
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  // On success, return the same reference — no copy, no normalisation. Callers
  // must NOT mutate `data`; it aliases the input. The double-cast is the
  // documented trust boundary: rules 1-6 have verified each field's presence
  // and type, so the structural compatibility is guaranteed at runtime even
  // though TS can't follow the per-field checks. Centralising this single cast
  // in the validator keeps the rest of the codebase cast-free.
  // type-coverage:ignore-next-line — documented validator trust boundary
  return { valid: true, data: o as unknown as Directive };
}

// checkRunStageShared — the field set common to run-stage and
// dispatch-subagent. `kind` is threaded through so each error names the actual
// kind being validated (e.g. "dispatch-subagent: missing required field: lead_agent").
function checkRunStageShared(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  checkString(o, "stage", kind, errors);
  checkString(o, "phase", kind, errors);
  checkString(o, "lead_agent", kind, errors);
  checkStringArray(o, "support_agents", kind, errors);
  checkString(o, "mode", kind, errors);
  checkEnum(o, "mode", VALID_MODES, kind, errors);
  checkOptionalPipeline(o, kind, errors);
  checkStringArray(o, "inline_context_paths", kind, errors);
  if (o.lead_persona !== undefined) {
    const persona = o.lead_persona;
    if (!isPlainObject(persona) || typeof persona.path !== "string" || typeof persona.text !== "string") {
      errors.push(`${kind}: lead_persona must be an object with string path and text`);
    }
  }
  if (o.inline_context_after_check !== undefined) {
    const after = o.inline_context_after_check;
    const listed = Array.isArray(o.inline_context_paths) ? o.inline_context_paths.length : 0;
    if (typeof after !== "number" || !Number.isInteger(after) || after < 1 || after > listed) {
      errors.push(`${kind}: inline_context_after_check must be a whole number from 1 to the inline_context_paths count`);
    }
  }
  checkOptionalStringArray(o, "context_warnings", kind, errors);
  checkOptionalKeptReplies(o, kind, errors);
  checkOptionalParkedReply(o, kind, errors);
  checkGate(o, "gate", kind, errors);
  checkString(o, "memory_path", kind, errors);
  checkStringArray(o, "consumes", kind, errors);
  checkStringArray(o, "produces", kind, errors);
  checkAgentNote(o, "repos_note", carriesRepoPlaceholder(o), kind, errors);
  checkAgentNote(
    o, "units_note",
    Array.isArray(o.consumes) && o.consumes.some((path) => typeof path === "string" && path.includes("{unit-name}")),
    kind, errors,
  );
  checkStringArray(o, "rules_in_context", kind, errors);
  if (o.rules_content !== undefined) {
    checkPathTextArray(o, "rules_content", kind, errors);
  }
  if (o.rules_held !== undefined) {
    if (typeof o.rules_held !== "string" || !/^sha256:[0-9a-f]{64}$/.test(o.rules_held)) {
      errors.push(`${kind}: rules_held must be a sha256 bundle digest`);
    } else if (o.rules_content !== undefined && o.rules_held_note === undefined) {
      errors.push(`${kind}: rules_held beside rules_content needs rules_held_note, which says which files are which`);
    }
  }
  if (o.rules_held_note !== undefined) {
    if (typeof o.rules_held_note !== "string" || o.rules_held_note === "") {
      errors.push(`${kind}: rules_held_note must be a non-empty string`);
    } else if (o.rules_held === undefined) {
      errors.push(`${kind}: rules_held_note goes only beside rules_held`);
    }
  }
  checkStringArray(o, "sensors_applicable", kind, errors);
  checkCeremony(o, kind, errors);
  checkOptionalAnswerMode(o, kind, errors);
  checkString(o, "stage_file", kind, errors);
  checkOptionalLegacyPlanApprovalChoices(o, kind, errors);
  checkOptionalString(o, "conductor_persona", kind, errors);
  // next_stage: optional-nullable on a run-stage directive. Present as a string
  // names the following in-scope stage; null means this is the final in-scope
  // stage; absent carries no name. So string OR null validates; any other
  // present value is rejected.
  checkOptionalNullableString(o, "next_stage", kind, errors);
  // reviewer fields — optional on a run-stage directive (present only when the
  // stage declares a reviewer). Mirror the stage-schema validator: reviewer is
  // an optional string, reviewer_max_iterations an optional positive integer.
  checkOptionalString(o, "reviewer", kind, errors);
  checkOptionalString(o, "review_artifact", kind, errors);
  checkOptionalPositiveInteger(o, "reviewer_max_iterations", kind, errors);
  checkOptionalString(o, "review_class", kind, errors);
  checkEnum(o, "review_class", VALID_REVIEW_CLASSES, kind, errors);
  if ("review_class" in o && typeof o.reviewer !== "string") {
    errors.push(`${kind}: review_class requires reviewer`);
  }
  if (
    typeof o.reviewer === "string" &&
    typeof o.review_artifact !== "string"
  ) {
    errors.push(`${kind}: reviewer requires review_artifact`);
  }
  if (
    "review_artifact" in o &&
    typeof o.review_artifact === "string" &&
    typeof o.reviewer !== "string"
  ) {
    errors.push(`${kind}: review_artifact requires reviewer`);
  }
  if (kind === "run-stage") {
    checkOptionalProtocolModules(o, kind, errors);
    checkOptionalTrue(o, "swarm_settled", kind, errors);
    checkOptionalTrue(o, "gate_only", kind, errors);
    checkOptionalRevisionCycle(o, kind, errors);
    checkOptionalQuestionId(o, kind, errors);
    checkOptionalString(o, "unit_record_step", kind, errors);
    checkOptionalTrue(o, "build_settled", kind, errors);
    checkOptionalTrue(o, "questions_only", kind, errors);
    checkOptionalApproveTogether(o, kind, errors);
  }
  // unit: optional on a run-stage directive (present only on a per-unit
  // Construction directive resolved to a concrete Unit of Work). A present
  // value must be a string; absent is valid.
  checkOptionalString(o, "unit", kind, errors);
  checkOptionalString(o, "unit_gate", kind, errors);
  checkEnum(
    o,
    "unit_gate",
    ["per-stage", "unit-end"] as const,
    kind,
    errors,
  );
  if ("unit_gate" in o && typeof o.unit !== "string") {
    errors.push(`${kind}: unit_gate requires unit`);
  }
  if ("construction_policy" in o) {
    const policy = o.construction_policy;
    if (!isObject(policy) || o.phase !== "construction") {
      errors.push(`${kind}: construction_policy requires a Construction policy object`);
    } else {
      checkEnum(policy, "iteration", ["unit-major", "stage-major"], kind, errors);
      checkEnum(policy, "execution", ["serial", "swarm"], kind, errors);
      checkEnum(policy, "autonomy", ["unset", "gated", "autonomous"], kind, errors);
      for (const field of ["offer_autonomy", "human_completion_required", "completion_only"]) {
        if (typeof policy[field] !== "boolean") errors.push(`${kind}: construction_policy.${field} must be boolean`);
      }
    }
  }
  if ("construction_checkpoint" in o) {
    const checkpoint = o.construction_checkpoint;
    if (!isObject(checkpoint) || o.phase !== "construction" || checkpoint.unit !== o.unit) {
      errors.push(`${kind}: construction_checkpoint must name this Construction Unit`);
    } else {
      checkEnum(checkpoint, "kind", ["unit", "skeleton"], kind, errors);
      for (const field of ["ready", "verified", "approved", "human_required", "command_authorized"]) {
        if (typeof checkpoint[field] !== "boolean") errors.push(`${kind}: construction_checkpoint.${field} must be boolean`);
      }
      for (const field of ["fingerprint", "proof_path"]) {
        if (typeof checkpoint[field] !== "string") errors.push(`${kind}: construction_checkpoint.${field} must be string`);
      }
      if (checkpoint.verification_command !== null && typeof checkpoint.verification_command !== "string") {
        errors.push(`${kind}: construction_checkpoint.verification_command must be string or null`);
      }
      for (const field of ["stages", "errors"]) {
        if (!Array.isArray(checkpoint[field]) || !checkpoint[field].every((entry: unknown) => typeof entry === "string")) {
          errors.push(`${kind}: construction_checkpoint.${field} must be a string array`);
        }
      }
      const rereview = checkpoint.rereview;
      if (
        "rereview" in checkpoint &&
        (!isObject(rereview) || typeof rereview.command !== "string" || !Number.isSafeInteger(rereview.iteration))
      ) errors.push(`${kind}: construction_checkpoint.rereview must carry its review request`);
      const rechecked = checkpoint.rechecked;
      if (
        "rechecked" in checkpoint &&
        (!isObject(rechecked) || typeof rechecked.verdict !== "string" || typeof rechecked.approved_before !== "boolean" ||
          (rechecked.changed !== "code" && rechecked.changed !== "documents"))
      ) errors.push(`${kind}: construction_checkpoint.rechecked must carry its verdict`);
      const notFinished = checkpoint.review_not_finished;
      if (
        "review_not_finished" in checkpoint &&
        (!isObject(notFinished) ||
          (typeof notFinished.question !== "string" && notFinished.approved_in_words !== true) ||
          !Array.isArray(notFinished.stages) || !notFinished.stages.every((stage: unknown) => typeof stage === "string"))
      ) errors.push(`${kind}: construction_checkpoint.review_not_finished must carry its stages and its question or approved_in_words`);
    }
  }
  if ("artifact_reuse" in o) {
    const reuse = o.artifact_reuse;
    if (!isObject(reuse) || o.phase !== "construction" || reuse.unit !== o.unit || reuse.decision !== "redo") {
      errors.push(`${kind}: artifact_reuse must be the redo decision for this Construction Unit`);
    }
  }
  if ("questions_answered" in o) {
    const kept = o.questions_answered;
    if (!isObject(kept) || typeof kept.path !== "string" || !kept.path.endsWith("-questions.md")) {
      errors.push(`${kind}: questions_answered must name the stage's questions file`);
    }
  }
  if ("swarm_checkpoint" in o) {
    const checkpoint = o.swarm_checkpoint;
    if (!isObject(checkpoint) || o.phase !== "construction" || o.stage !== "code-generation") {
      errors.push(`${kind}: swarm_checkpoint requires Code Generation`);
    } else {
      if (!Number.isSafeInteger(checkpoint.batch) || (checkpoint.batch as number) < 1) {
        errors.push(`${kind}: swarm_checkpoint.batch must be a positive integer`);
      }
      for (const field of ["ready", "approved", "human_required"]) {
        if (typeof checkpoint[field] !== "boolean") errors.push(`${kind}: swarm_checkpoint.${field} must be boolean`);
      }
      if (typeof checkpoint.fingerprint !== "string") errors.push(`${kind}: swarm_checkpoint.fingerprint must be string`);
      for (const field of ["units", "errors"]) {
        const values = checkpoint[field];
        if (!Array.isArray(values) || !values.every((entry: unknown) => typeof entry === "string")) {
          errors.push(`${kind}: swarm_checkpoint.${field} must be a string array`);
        }
      }
    }
  }
  // consumes_absent: optional (present only when a declared consume's file is
  // missing at emit time). Each entry must be {path: string, expected: boolean}.
  checkOptionalConsumesAbsent(o, "consumes_absent", kind, errors);
}

// --- Helpers (mirror aidlc-stage-schema.ts: presence first, then type) ---

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function checkOptionalStageValidity(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(STAGE_VALIDITY_FIELD in o)) return;
  const raw = o[STAGE_VALIDITY_FIELD];
  if (!isPlainObject(raw)) {
    errors.push(`${kind}: ${STAGE_VALIDITY_FIELD} must be object, got ${describe(raw)}`);
    return;
  }
  const allowed = new Set([
    "state",
    "directly_stale",
    "needs_revalidation",
    "untracked",
    "earliest_affected_stage",
    "warning",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      errors.push(`${kind}: ${STAGE_VALIDITY_FIELD} unknown key: ${key}`);
    }
  }
  if (!(["drifted", "untracked", "unavailable"] as unknown[]).includes(raw.state)) {
    errors.push(
      `${kind}: ${STAGE_VALIDITY_FIELD}.state must be drifted, untracked, or unavailable`,
    );
  }
  for (const field of [
    "directly_stale",
    "needs_revalidation",
    "untracked",
  ] as const) {
    const value = raw[field];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      errors.push(`${kind}: ${STAGE_VALIDITY_FIELD}.${field} must be string array`);
    }
  }
  if (
    raw.earliest_affected_stage !== null &&
    typeof raw.earliest_affected_stage !== "string"
  ) {
    errors.push(
      `${kind}: ${STAGE_VALIDITY_FIELD}.earliest_affected_stage must be string or null`,
    );
  }
  if (typeof raw.warning !== "string") {
    errors.push(`${kind}: ${STAGE_VALIDITY_FIELD}.warning must be string`);
  }
}

// The remedies of a guard-recovery ask. Every remedy names a closed `op`, which
// is what routing compares; `action` instructs the conductor, and a remedy put
// to the person carries the `label` and `description` they read. An
// `agent_work` ask holds only the conductor's own ways on. An EMPTY
// remedies array is the terminal ask and must carry `state_signature`: the
// engine found no authority-preserving exit, and the human is told so with the
// exact situation to escalate instead of being shown an error.
function checkGuardRemedies(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("remedies" in o)) {
    errors.push(`${kind}: missing required field: remedies`);
    return;
  }
  if (!Array.isArray(o.remedies)) {
    errors.push(`${kind}: remedies must be an array`);
    return;
  }
  const terminal = "state_signature" in o;
  if ("detail" in o && !terminal) {
    errors.push(`${kind}: detail is valid only on a terminal guard-recovery ask`);
  }
  if (o.agent_work === true && terminal) {
    errors.push(`${kind}: a terminal guard-recovery ask is never the conductor's own work`);
  }
  if (terminal) {
    if (
      typeof o.state_signature !== "string" ||
      !/^[0-9a-f]{64}$/.test(o.state_signature)
    ) {
      errors.push(`${kind}: state_signature must be a sha256 hex digest`);
    }
    if (o.remedies.length !== 0) {
      errors.push(
        `${kind}: a terminal guard-recovery ask (state_signature present) carries no remedies`,
      );
    }
    return;
  }
  if (o.remedies.length === 0) {
    errors.push(
      `${kind}: remedies must be a non-empty array unless state_signature marks the ask terminal`,
    );
    return;
  }
  const allowed = new Set([
    "op",
    "label",
    "description",
    "action",
    "operation",
    "interaction",
    "command",
    "requiresHuman",
    "executableNow",
  ]);
  const ops: ReadonlySet<string> = new Set(GUARD_REMEDY_OPS);
  for (let index = 0; index < o.remedies.length; index++) {
    const remedy = o.remedies[index];
    if (!isPlainObject(remedy)) {
      errors.push(`${kind}: remedies[${index}] must be object`);
      continue;
    }
    for (const key of Object.keys(remedy)) {
      if (!allowed.has(key)) {
        errors.push(`${kind}: remedies[${index}] unknown key: ${key}`);
      }
    }
    if (typeof remedy.op !== "string" || !ops.has(remedy.op)) {
      errors.push(
        `${kind}: remedies[${index}].op must be one of ${GUARD_REMEDY_OPS.join(" | ")}`,
      );
    }
    if (typeof remedy.action !== "string" || remedy.action.length === 0) {
      errors.push(`${kind}: remedies[${index}].action must be non-empty string`);
    }
    // The interaction the remedy's shape implies when it does not say (as
    // evaluateGuardRefusal derives it): only `external-work` is the
    // conductor's own; anything else is put to the person in their words.
    const implied = "interaction" in remedy
      ? String(remedy.interaction)
      : "operation" in remedy ? "command" : remedy.requiresHuman === true ? "human-input" : "external-work";
    if (o.agent_work === true) {
      if (implied !== "external-work") {
        errors.push(`${kind}: remedies[${index}] of the conductor's own work must be external-work`);
      }
    } else if (implied !== "external-work") {
      for (const field of ["label", "description"] as const) {
        if (typeof remedy[field] !== "string" || remedy[field].length === 0) {
          errors.push(`${kind}: remedies[${index}].${field} must be non-empty string`);
        }
      }
    }
    if (
      "interaction" in remedy &&
      !["command", "human-input", "external-work"].includes(String(remedy.interaction))
    ) {
      errors.push(`${kind}: remedies[${index}].interaction must be command, human-input, or external-work`);
    }
    if ("operation" in remedy) {
      if (
        !isGuardRecoveryOperation(remedy.operation) ||
        !guardOperationMatchesRemedy(
          remedy.operation,
          String(remedy.op),
          String(o.stage),
          typeof o.unit === "string" ? o.unit : undefined,
        )
      ) {
        errors.push(`${kind}: remedies[${index}].operation must match the offered remedy and target`);
      }
      if (typeof remedy.command !== "string" || remedy.interaction !== "command") {
        errors.push(`${kind}: remedies[${index}].operation requires a command interaction and command`);
      }
      if (remedy.requiresHuman !== true) {
        errors.push(`${kind}: remedies[${index}].recovery reset requires human selection`);
      }
    } else if (remedy.interaction === "command") {
      errors.push(`${kind}: remedies[${index}].command interaction requires an operation`);
    }
    if ("command" in remedy) {
      if (typeof remedy.command !== "string" || remedy.command.trim().length === 0) {
        errors.push(`${kind}: remedies[${index}].command must be non-empty string`);
      } else {
        if (/<[A-Za-z][^<>]*>/.test(remedy.command)) {
          errors.push(
            `${kind}: remedies[${index}].command must not contain unresolved placeholders`,
          );
        }
        if (
          !isGuardRecoveryOperation(remedy.operation) ||
          !guardOperationMatchesCommand(remedy.operation, remedy.command)
        ) {
          errors.push(
            `${kind}: remedies[${index}].command must exactly render its structured recovery operation for a source or native install`,
          );
        }
      }
    }
    if (
      (remedy.interaction === "human-input" && remedy.requiresHuman !== true) ||
      (remedy.interaction === "external-work" && remedy.requiresHuman !== false)
    ) {
      errors.push(`${kind}: remedies[${index}].interaction must agree with requiresHuman`);
    }
    if (typeof remedy.requiresHuman !== "boolean") {
      errors.push(`${kind}: remedies[${index}].requiresHuman must be boolean`);
    }
    if (remedy.executableNow !== true) {
      errors.push(`${kind}: remedies[${index}].executableNow must be true`);
    }
  }
}

function checkString(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) {
    errors.push(`${kind}: missing required field: ${field}`);
    return;
  }
  if (typeof o[field] !== "string") {
    errors.push(`${kind}: ${field} must be string, got ${describe(o[field])}`);
  }
}

// checkGate — the gate field accepts a boolean (every deterministic case) OR
// the string sentinel GATE_UNRESOLVED (the classify round-trip's skeleton case).
// Any other value — including a different string — is rejected, so a typo'd
// sentinel surfaces loudly rather than being acted on as a deferred gate.
function checkGate(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) {
    errors.push(`${kind}: missing required field: ${field}`);
    return;
  }
  const v = o[field];
  if (typeof v !== "boolean" && v !== GATE_UNRESOLVED) {
    errors.push(
      `${kind}: ${field} must be boolean or "${GATE_UNRESOLVED}", got ${describe(v)}`,
    );
  }
}

// checkOptionalString — a field that may be absent, but if present must be a
// string (e.g. conductor_persona, delivered only on the first run-stage).
// An agent note is one non-empty sentence, and only beside the field it is about.
function checkOptionalRepoFacts(o: Record<string, unknown>, kind: DirectiveKind, errors: string[]): void {
  if (!("repo_facts" in o)) return;
  const facts = o.repo_facts;
  const count = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0;
  const minutes = isPlainObject(facts) ? facts.minutes_per_repository : undefined;
  if (
    !isPlainObject(facts) || !count(facts.repositories) ||
    ("lines" in facts && !count(facts.lines)) ||
    !isPlainObject(minutes) || !count(minutes.low) || !count(minutes.high)
  ) {
    errors.push(`${kind}: repo_facts must be { repositories, lines?, minutes_per_repository: { low, high } } of whole numbers`);
  }
}

function checkAgentNote(
  o: Record<string, unknown>,
  field: string,
  besideItsField: boolean,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  if (typeof o[field] !== "string" || o[field] === "") {
    errors.push(`${kind}: ${field} must be a non-empty string`);
  } else if (!besideItsField) {
    errors.push(`${kind}: ${field} goes only beside the field it is about`);
  }
}

function checkOptionalString(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  if (typeof o[field] !== "string") {
    errors.push(`${kind}: ${field} must be string, got ${describe(o[field])}`);
  }
}

// checkOptionalLevel: a depth or test strategy, in the state file's words.
function checkOptionalLevel(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  if (!["Minimal", "Standard", "Comprehensive"].includes(o[field] as string)) {
    errors.push(`${kind}: ${field} must be Minimal, Standard or Comprehensive, got ${describe(o[field])}`);
  }
}

// checkOptionalCodeGenerationPlanState: the plan-or-build state on a
// code-generation run-stage or invoke-swarm.
function checkOptionalCodeGenerationPlanState(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("plan_approval" in o)) return;
  const value = o.plan_approval;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: plan_approval must be object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!["status", "note", "feedback", "units", "skipped", "notice", "next"].includes(key)) {
      errors.push(`${kind}: plan_approval unknown key: ${key}`);
    }
  }
  if (!(CODE_GENERATION_PLAN_STATUSES as readonly unknown[]).includes(value.status)) {
    errors.push(
      `${kind}: plan_approval.status must be one of ${CODE_GENERATION_PLAN_STATUSES.join(" | ")}, got ${describe(value.status)}`,
    );
  }
  for (const field of ["note", "feedback", "notice", "next"] as const) {
    if (field in value && typeof value[field] !== "string") {
      errors.push(`${kind}: plan_approval.${field} must be string, got ${describe(value[field])}`);
    }
  }
  if ("skipped" in value && (value.skipped !== true || value.status !== "approved")) {
    errors.push(`${kind}: plan_approval.skipped must be true and only on an approved status`);
  }
  if ("units" in value) {
    if (!Array.isArray(value.units) || value.units.length === 0) {
      errors.push(`${kind}: plan_approval.units must be a non-empty array`);
      return;
    }
    for (const entry of value.units) {
      if (
        !isPlainObject(entry) ||
        typeof entry.unit !== "string" ||
        !["plan", "revise", "repair"].includes(String(entry.status)) ||
        ("note" in entry && typeof entry.note !== "string") ||
        ("feedback" in entry && typeof entry.feedback !== "string") ||
        Object.keys(entry).some((key) => !["unit", "status", "note", "feedback"].includes(key))
      ) {
        errors.push(`${kind}: plan_approval.units entries need unit, a plan|revise|repair status, and optional note and feedback strings`);
        return;
      }
    }
  }
}

// checkPlanApprovalAskContent: the engine's Plan Approval question.
function checkPlanApprovalAskContent(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  const value = o.plan_approval;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: plan-approval requires a plan_approval object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!["targets", "choices", "editing", "note", "next"].includes(key)) {
      errors.push(`${kind}: plan_approval unknown key: ${key}`);
    }
  }
  if (!Array.isArray(value.targets) || value.targets.length === 0) {
    errors.push(`${kind}: plan_approval.targets must be a non-empty array`);
  } else {
    for (const target of value.targets) {
      const valid = isPlainObject(target) &&
        (target.unit === null || typeof target.unit === "string") &&
        typeof target.plan_path === "string" &&
        typeof target.instructions_path === "string" &&
        typeof target.questions_path === "string" &&
        Array.isArray(target.summary) &&
        target.summary.every((line) => typeof line === "string") &&
        Object.keys(target).every((key) =>
          ["unit", "plan_path", "instructions_path", "questions_path", "summary"].includes(key));
      if (!valid) {
        errors.push(`${kind}: plan_approval.targets entries need unit, plan_path, instructions_path, questions_path, and summary lines`);
        break;
      }
    }
  }
  if (
    !Array.isArray(value.choices) ||
    value.choices.length !== 3 ||
    !value.choices.every((choice) => typeof choice === "string" && choice.length > 0)
  ) {
    errors.push(`${kind}: plan_approval.choices must be three non-empty strings`);
  }
  if (typeof value.editing !== "boolean") {
    errors.push(`${kind}: plan_approval.editing must be boolean, got ${describe(value.editing)}`);
  }
  for (const field of ["note", "next"] as const) {
    if (field in value && typeof value[field] !== "string") {
      errors.push(`${kind}: plan_approval.${field} must be string, got ${describe(value[field])}`);
    }
  }
}

function checkOptionalLegacyPlanApprovalChoices(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("legacy_plan_approval_choices" in o)) return;
  const value = o.legacy_plan_approval_choices;
  if (!isPlainObject(value)) {
    errors.push(
      `${kind}: legacy_plan_approval_choices must be object, got ${describe(value)}`,
    );
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== "approve" && key !== "request_changes") {
      errors.push(
        `${kind}: legacy_plan_approval_choices unknown key: ${key}`,
      );
    }
  }
  const approve = value.approve;
  const requestChanges = value.request_changes;
  if (typeof approve !== "string") {
    errors.push(
      `${kind}: legacy_plan_approval_choices.approve must be string, got ${describe(approve)}`,
    );
  }
  if (typeof requestChanges !== "string") {
    errors.push(
      `${kind}: legacy_plan_approval_choices.request_changes must be string, got ${describe(requestChanges)}`,
    );
  }
  if (typeof approve !== "string" || typeof requestChanges !== "string") return;
  const approveMatch = /^Approve Plan \[([0-9a-f]{12})\]$/.exec(approve);
  const changesMatch =
    /^Request Changes \[([0-9a-f]{12})\]$/.exec(requestChanges);
  if (!approveMatch || !changesMatch || approveMatch[1] !== changesMatch[1]) {
    errors.push(
      `${kind}: legacy_plan_approval_choices must carry matching protected choice labels`,
    );
  }
}

// checkOptionalBoolean — a field that may be absent, but if present must be a
// boolean (e.g. run-stage.single, emitted only for isolated stage runners).
function checkOptionalBoolean(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  if (typeof o[field] !== "boolean") {
    errors.push(`${kind}: ${field} must be boolean, got ${describe(o[field])}`);
  }
}

function checkOptionalPipeline(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("pipeline" in o)) return;
  const value = o.pipeline;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: pipeline must be object, got ${describe(value)}`);
    return;
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (key !== "links" && key !== "completed" && key !== "completed_other_repos" && key !== "record") {
      errors.push(`${kind}: pipeline unknown key: ${key}`);
    }
  }
  checkStringArray(value, "links", kind, errors);
  checkStringArray(value, "completed", kind, errors);
  if (
    "completed_other_repos" in value &&
    (!Number.isInteger(value.completed_other_repos) || (value.completed_other_repos as number) < 1)
  ) {
    errors.push(`${kind}: pipeline.completed_other_repos must be a positive integer`);
  }
  if (!Array.isArray(value.record)) {
    errors.push(`${kind}: pipeline.record must be array, got ${describe(value.record)}`);
    return;
  }
  value.record.forEach((row, index) => {
    if (
      !isPlainObject(row) || typeof row.link !== "string" || typeof row.command !== "string" ||
      ("repo" in row && typeof row.repo !== "string")
    ) {
      errors.push(`${kind}: pipeline.record[${index}] must be { link, repo?, command } strings`);
    }
  });
}

function checkOptionalKeptReplies(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("kept_replies" in o)) return;
  const value = o.kept_replies;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: kept_replies must be object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!["questions", "answers", "replies", "note"].includes(key)) errors.push(`${kind}: kept_replies unknown key: ${key}`);
  }
  checkStringArray(value, "questions", kind, errors);
  checkStringArray(value, "answers", kind, errors);
  checkStringArray(value, "replies", kind, errors);
  checkString(value, "note", kind, errors);
}

function checkOptionalParkedReply(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("parked_reply" in o)) return;
  const value = o.parked_reply;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: parked_reply must be object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== "words" && key !== "note") errors.push(`${kind}: parked_reply unknown key: ${key}`);
  }
  checkString(value, "words", kind, errors);
  checkString(value, "note", kind, errors);
}

function checkOptionalApproveTogether(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("approve_together" in o)) return;
  const v = o.approve_together;
  const stages = typeof v === "object" && v !== null ? (v as Record<string, unknown>).stages : undefined;
  const units = typeof v === "object" && v !== null ? (v as Record<string, unknown>).units : undefined;
  const prompt = typeof v === "object" && v !== null ? (v as Record<string, unknown>).prompt : undefined;
  if (
    !Array.isArray(stages) || stages.length < 2 ||
    !stages.every((s) =>
      typeof s === "object" && s !== null &&
      typeof (s as Record<string, unknown>).slug === "string" &&
      typeof (s as Record<string, unknown>).name === "string") ||
    !Array.isArray(units) || units.length === 0 || !units.every((u) => typeof u === "string") ||
    typeof prompt !== "string" || prompt.length === 0
  ) {
    errors.push(`${kind}: approve_together must carry two or more stages, the Units and a prompt`);
  }
}

function checkOptionalTrue(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  if (o[field] !== true) {
    errors.push(`${kind}: ${field} must be true when present, got ${describe(o[field])}`);
  }
}

// checkOptionalNullableString - a field that may be absent, but if present must
// be a string OR null (e.g. next_stage, where null is the meaningful "final
// in-scope stage" signal, distinct from absent).
function checkOptionalNullableString(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  const v = o[field];
  if (v !== null && typeof v !== "string") {
    errors.push(`${kind}: ${field} must be string or null, got ${describe(v)}`);
  }
}

// checkOptionalPositiveInteger — a field that may be absent, but if present
// must be a positive integer (>= 1) — e.g. reviewer_max_iterations. Mirrors
// the stage-schema validator's checkPositiveInteger so the directive contract
// matches the frontmatter contract.
function checkOptionalPositiveInteger(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o) || o[field] === undefined) return;
  const v = o[field];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    errors.push(
      `${kind}: ${field} must be a positive integer, got ${describe(v)}`,
    );
  }
}

// The id of the question a step asks or shows again (aidlc-questions.ts): the
// record's own, eight lowercase hex digits.
function checkOptionalQuestionId(o: Record<string, unknown>, kind: DirectiveKind, errors: string[]): void {
  if (!("question_id" in o)) return;
  if (typeof o.question_id !== "string" || !/^[0-9a-f]{8}$/.test(o.question_id)) {
    errors.push(`${kind}: question_id must be eight lowercase hex digits, got ${describe(o.question_id)}`);
  }
}

// The gate's change-request count and what it opens, on the reply or step
// that shows the gate.
function checkOptionalRevisionCycle(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  checkOptionalPositiveInteger(o, "revision_cycle", kind, errors);
  if (!("accept_as_is" in o)) return;
  if (typeof o.accept_as_is !== "string") {
    errors.push(`${kind}: accept_as_is must be string, got ${describe(o.accept_as_is)}`);
  }
  checkEnum(o, "accept_as_is", ["offered", "next-revision"], kind, errors);
}

function checkPositiveInteger(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) {
    errors.push(`${kind}: missing required field: ${field}`);
    return;
  }
  const v = o[field];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    errors.push(
      `${kind}: ${field} must be a positive integer, got ${describe(v)}`,
    );
  }
}

// checkOptionalStringArray - a field that may be absent, but if present must
// be an array of strings. Mirrors checkStringArray's per-element error wording
// with the checkOptional* early-return idiom.
function checkOptionalStringArray(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  checkStringArray(o, field, kind, errors);
}

function checkCeremony(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("ceremony" in o)) {
    errors.push(`${kind}: missing required field: ceremony`);
    return;
  }
  const value = o.ceremony;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: ceremony must be object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!(CEREMONY_KEYS as readonly string[]).includes(key)) {
      errors.push(`${kind}: ceremony unknown key: ${key}`);
    }
  }
  for (const key of CEREMONY_KEYS) {
    if (!(key in value)) {
      errors.push(`${kind}: missing required field: ceremony.${key}`);
    } else if (
      typeof value[key] !== "string" ||
      !(CEREMONY_SETTINGS as readonly string[]).includes(value[key])
    ) {
      errors.push(
        `${kind}: ceremony.${key} must be one of ${CEREMONY_SETTINGS.join(" | ")}, got ${describe(value[key])}`,
      );
    }
  }
}

const ANSWER_MODE_KEYS = ["mode", "ask", "reused_from", "notice"] as const;

function checkOptionalAnswerMode(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("answer_mode" in o)) return;
  const value = o.answer_mode;
  if (!isPlainObject(value)) {
    errors.push(`${kind}: answer_mode must be object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (!(ANSWER_MODE_KEYS as readonly string[]).includes(key)) {
      errors.push(`${kind}: answer_mode unknown key: ${key}`);
    }
  }
  if (value.mode !== null && !(["guide", "file", "chat", "recommended"] as const as readonly unknown[]).includes(value.mode)) {
    errors.push(`${kind}: answer_mode.mode must be guide | file | chat | recommended | null, got ${describe(value.mode)}`);
  }
  if (typeof value.ask !== "boolean") {
    errors.push(`${kind}: answer_mode.ask must be boolean, got ${describe(value.ask)}`);
  } else if (value.ask === (value.mode !== null)) {
    errors.push(`${kind}: answer_mode.ask must be true exactly when answer_mode.mode is null`);
  }
  if (typeof value.notice !== "string" || value.notice.length === 0) {
    errors.push(`${kind}: answer_mode.notice must be a nonblank string, got ${describe(value.notice)}`);
  }
  if (value.reused_from !== null && typeof value.reused_from !== "string") {
    errors.push(`${kind}: answer_mode.reused_from must be string or null, got ${describe(value.reused_from)}`);
  }
}

function checkOptionalProtocolModules(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!("protocol_modules" in o)) return;
  const value = o.protocol_modules;
  if (!Array.isArray(value)) {
    errors.push(
      `${kind}: protocol_modules must be array, got ${describe(value)}`,
    );
    return;
  }
  for (let i = 0; i < value.length; i++) {
    const moduleName = value[i];
    if (
      typeof moduleName !== "string" ||
      !(VALID_PROTOCOL_MODULES as readonly string[]).includes(moduleName)
    ) {
      errors.push(
        `${kind}: protocol_modules[${i}] must be one of ${VALID_PROTOCOL_MODULES.join(" | ")}`,
      );
    }
  }
}

// checkPathTextArray - a required array of {path: string, text: string}
// objects, used by load-steering's deterministic rule-content payload.
function checkPathTextArray(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) {
    errors.push(`${kind}: missing required field: ${field}`);
    return;
  }
  const v: unknown = o[field];
  if (!Array.isArray(v)) {
    errors.push(`${kind}: ${field} must be array, got ${describe(v)}`);
    return;
  }
  const arr: unknown[] = v;
  arr.forEach((item: unknown, i: number) => {
    if (!isPlainObject(item)) {
      errors.push(
        `${kind}: ${field}[${i}] must be object, got ${describe(item)}`,
      );
      return;
    }
    if (typeof item.path !== "string") {
      errors.push(
        `${kind}: ${field}[${i}].path must be string, got ${describe(item.path)}`,
      );
    }
    if (typeof item.text !== "string") {
      errors.push(
        `${kind}: ${field}[${i}].text must be string, got ${describe(item.text)}`,
      );
    }
  });
}

// checkOptionalConsumesAbsent — a field that may be absent, but if present
// must be an array of {path: string, expected: boolean} objects. Mirrors the
// checkOptional* early-return idiom and checkStringArray's per-element error
// wording.
function checkOptionalConsumesAbsent(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  const v: unknown = o[field];
  if (!Array.isArray(v)) {
    errors.push(`${kind}: ${field} must be array, got ${describe(v)}`);
    return;
  }
  const arr: unknown[] = v;
  arr.forEach((item: unknown, i: number) => {
    if (!isPlainObject(item)) {
      errors.push(
        `${kind}: ${field}[${i}] must be object, got ${describe(item)}`,
      );
      return;
    }
    if (typeof item.path !== "string") {
      errors.push(
        `${kind}: ${field}[${i}].path must be string, got ${describe(item.path)}`,
      );
    }
    if (typeof item.expected !== "boolean") {
      errors.push(
        `${kind}: ${field}[${i}].expected must be boolean, got ${describe(item.expected)}`,
      );
    }
  });
}

function checkOptionalWave(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return;
  const value: unknown = o[field];
  if (!isPlainObject(value)) {
    errors.push(`${kind}: ${field} must be object, got ${describe(value)}`);
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== "batch_index" && key !== "entries") {
      errors.push(`${kind}: ${field}: unknown key: ${key}`);
    }
  }
  if (
    typeof value.batch_index !== "number" ||
    !Number.isInteger(value.batch_index) ||
    value.batch_index < 0
  ) {
    errors.push(
      `${kind}: ${field}.batch_index must be a non-negative integer, got ${describe(value.batch_index)}`,
    );
  }
  if (!Array.isArray(value.entries)) {
    errors.push(
      `${kind}: ${field}.entries must be array, got ${describe(value.entries)}`,
    );
    return;
  }
  if (value.entries.length === 0) {
    errors.push(`${kind}: ${field}.entries must contain at least one entry`);
    return;
  }

  const known = new Set([
    "unit",
    "unit_kind",
    "build_required",
    "completion_required",
    "review_state",
    "review_iteration",
    "unit_memory_path",
    "consumes",
    "consumes_absent",
    "produces",
    "required_produces",
    "questions_file",
  ]);
  const units = new Set<string>();
  value.entries.forEach((item: unknown, i: number) => {
    const prefix = `${kind}: ${field}.entries[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix} must be object, got ${describe(item)}`);
      return;
    }
    for (const key of Object.keys(item)) {
      if (!known.has(key)) errors.push(`${prefix}: unknown key: ${key}`);
    }
    if (typeof item.unit !== "string") {
      errors.push(`${prefix}.unit must be string, got ${describe(item.unit)}`);
    } else if (units.has(item.unit)) {
      errors.push(`${prefix}.unit duplicates "${item.unit}"`);
    } else {
      units.add(item.unit);
    }
    if (item.unit_kind !== null && typeof item.unit_kind !== "string") {
      errors.push(
        `${prefix}.unit_kind must be string or null, got ${describe(item.unit_kind)}`,
      );
    }
    if (typeof item.build_required !== "boolean") {
      errors.push(
        `${prefix}.build_required must be boolean, got ${describe(item.build_required)}`,
      );
    }
    if (typeof item.completion_required !== "boolean") {
      errors.push(
        `${prefix}.completion_required must be boolean, got ${describe(item.completion_required)}`,
      );
    }
    if (
      item.review_state !== "outstanding" &&
      item.review_state !== "retry-required" &&
      item.review_state !== "repair-required" &&
      item.review_state !== "recovery-required" &&
      item.review_state !== "escalation-required" &&
      item.review_state !== "READY" &&
      item.review_state !== "NOT-READY" &&
      item.review_state !== "not-required"
    ) {
      errors.push(
        `${prefix}.review_state must be one of outstanding | retry-required | repair-required | recovery-required | escalation-required | READY | NOT-READY | not-required, got ${JSON.stringify(item.review_state)}`,
      );
    }
    if (
      item.review_iteration !== null &&
      (
        typeof item.review_iteration !== "number" ||
        !Number.isInteger(item.review_iteration) ||
        item.review_iteration < 1
      )
    ) {
      errors.push(
        `${prefix}.review_iteration must be a positive integer or null, got ${describe(item.review_iteration)}`,
      );
    }
    for (const key of ["unit_memory_path"] as const) {
      if (typeof item[key] !== "string") {
        errors.push(`${prefix}.${key} must be string, got ${describe(item[key])}`);
      }
    }
    if ("questions_file" in item && typeof item.questions_file !== "string") {
      errors.push(`${prefix}.questions_file must be string, got ${describe(item.questions_file)}`);
    }
    for (const key of ["consumes", "produces", "required_produces"] as const) {
      const nested = item[key];
      if (!Array.isArray(nested)) {
        errors.push(`${prefix}.${key} must be array, got ${describe(nested)}`);
        continue;
      }
      nested.forEach((entry: unknown, j: number) => {
        if (typeof entry !== "string") {
          errors.push(
            `${prefix}.${key}[${j}] must be string, got ${describe(entry)}`,
          );
        }
      });
    }
    if (
      Array.isArray(item.required_produces) &&
      item.required_produces.length === 0
    ) {
      errors.push(
        `${prefix}.required_produces must contain at least one kind-applicable required path`,
      );
    }
    if (Array.isArray(item.produces) && Array.isArray(item.required_produces)) {
      const produces = new Set(item.produces);
      item.required_produces.forEach((path: unknown, j: number) => {
        if (typeof path === "string" && !produces.has(path)) {
          errors.push(
            `${prefix}.required_produces[${j}] must also appear in produces`,
          );
        }
      });
    }
    if (!Array.isArray(item.consumes_absent)) {
      errors.push(
        `${prefix}.consumes_absent must be array, got ${describe(item.consumes_absent)}`,
      );
    } else {
      item.consumes_absent.forEach((entry: unknown, j: number) => {
        if (!isPlainObject(entry)) {
          errors.push(
            `${prefix}.consumes_absent[${j}] must be object, got ${describe(entry)}`,
          );
          return;
        }
        if (typeof entry.path !== "string") {
          errors.push(
            `${prefix}.consumes_absent[${j}].path must be string, got ${describe(entry.path)}`,
          );
        }
        if (typeof entry.expected !== "boolean") {
          errors.push(
            `${prefix}.consumes_absent[${j}].expected must be boolean, got ${describe(entry.expected)}`,
          );
        }
      });
    }
  });
}

function checkStringArray(
  o: Record<string, unknown>,
  field: string,
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) {
    errors.push(`${kind}: missing required field: ${field}`);
    return;
  }
  const v: unknown = o[field];
  if (!Array.isArray(v)) {
    errors.push(`${kind}: ${field} must be array, got ${describe(v)}`);
    return;
  }
  const arr: unknown[] = v;
  arr.forEach((item: unknown, i: number) => {
    if (typeof item !== "string") {
      errors.push(`${kind}: ${field}[${i}] must be string, got ${describe(item)}`);
    }
  });
}

function checkEnum(
  o: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
  kind: DirectiveKind,
  errors: string[],
): void {
  if (!(field in o)) return; // presence already reported by checkString
  const v = o[field];
  if (typeof v !== "string") return; // type error already reported by checkString
  if (!allowed.includes(v)) {
    errors.push(`${kind}: ${field} must be one of ${allowed.join(" | ")}, got "${v}"`);
  }
}

function checkSelectCommands(
  o: Record<string, unknown>,
  kind: DirectiveKind,
  errors: string[],
  optional: readonly string[] = [],
): void {
  checkCommandRows(o, "select_commands", "selector", kind, errors, optional);
}

// A required array of `{ <key>: string, command: string }` rows.
// The choices of a question: a label each, a detail and a command when it has
// one. `required`: the field itself must be present (the plan offer always
// carries its choices). A choice's command is optional everywhere: a pick
// without one needs one more answer (the plan offer's "Use a different plan").
function checkChoices(o: Record<string, unknown>, kind: DirectiveKind, errors: string[], required: boolean): void {
  if (!("choices" in o)) {
    if (required) errors.push(`${kind}: missing required field: choices`);
    return;
  }
  const value = o.choices;
  if (!Array.isArray(value)) {
    errors.push(`${kind}: choices must be array, got ${describe(value)}`);
    return;
  }
  value.forEach((row, i) => {
    if (!isPlainObject(row)) {
      errors.push(`${kind}: choices[${i}] must be object, got ${describe(row)}`);
      return;
    }
    for (const rowKey of Object.keys(row)) {
      if (!["label", "detail", "command"].includes(rowKey)) errors.push(`${kind}: choices[${i}] unknown key: ${rowKey}`);
    }
    if (typeof row.label !== "string" || row.label === "") errors.push(`${kind}: choices[${i}].label must be a non-empty string`);
    for (const optional of ["detail", "command"]) {
      if (optional in row && typeof row[optional] !== "string") {
        errors.push(`${kind}: choices[${i}].${optional} must be string, got ${describe(row[optional])}`);
      }
    }
  });
}

function checkCommandRows(
  o: Record<string, unknown>,
  field: string,
  key: string,
  kind: DirectiveKind,
  errors: string[],
  optional: readonly string[] = [],
): void {
  if (!(field in o)) {
    errors.push(`${kind}: missing required field: ${field}`);
    return;
  }
  const value = o[field];
  if (!Array.isArray(value)) {
    errors.push(`${kind}: ${field} must be array, got ${describe(value)}`);
    return;
  }
  for (let i = 0; i < value.length; i++) {
    const row = value[i];
    if (!isPlainObject(row)) {
      errors.push(
        `${kind}: ${field}[${i}] must be object, got ${describe(row)}`,
      );
      continue;
    }
    for (const rowKey of Object.keys(row)) {
      if (rowKey !== key && rowKey !== "command" && !optional.includes(rowKey)) {
        errors.push(`${kind}: ${field}[${i}] unknown key: ${rowKey}`);
      } else if (optional.includes(rowKey) && typeof row[rowKey] !== "string") {
        errors.push(`${kind}: ${field}[${i}].${rowKey} must be string, got ${describe(row[rowKey])}`);
      }
    }
    if (typeof row[key] !== "string") {
      errors.push(
        `${kind}: ${field}[${i}].${key} must be string, got ${describe(row[key])}`,
      );
    }
    if (typeof row.command !== "string") {
      errors.push(
        `${kind}: ${field}[${i}].command must be string, got ${describe(row.command)}`,
      );
    }
  }
}

function checkUnitClaimRows(
  o: Record<string, unknown>,
  field: string,
  valueField: "holder" | "blocked_by",
  kind: DirectiveKind,
  errors: string[],
): void {
  const value = o[field];
  if (!Array.isArray(value)) {
    errors.push(`${kind}: field ${field} must be an array`);
    return;
  }
  for (let i = 0; i < value.length; i++) {
    const row = value[i];
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      errors.push(`${kind}: ${field}[${i}] must be an object`);
      continue;
    }
    const record = row as Record<string, unknown>;
    if (typeof record.unit !== "string") {
      errors.push(`${kind}: ${field}[${i}].unit must be a string`);
    }
    if (
      valueField === "holder" &&
      typeof record.holder !== "string"
    ) {
      errors.push(`${kind}: ${field}[${i}].holder must be a string`);
    }
    if (
      valueField === "blocked_by" &&
      (
        !Array.isArray(record.blocked_by) ||
        !record.blocked_by.every((entry) => typeof entry === "string")
      )
    ) {
      errors.push(`${kind}: ${field}[${i}].blocked_by must be a string array`);
    }
  }
}

// --- CLI self-check ---
//
// `bun aidlc-directive.ts` constructs one well-formed example of each of the 11
// kinds, validates each, prints one line per kind ("<kind>: VALID" or the
// errors), and exits 0 iff all 11 validate. Satisfies the acceptance check
// "bun .../aidlc-directive.ts validates the 11 kinds".
if (import.meta.main) {
  // One well-formed example per kind. run-stage mirrors the engine design's example
  // directive verbatim (domain-design); the others follow the same catalogue table.
  const examples: Directive[] = [
    {
      kind: "load-steering",
      stage: "domain-design",
      bundle: "sha256:0123456789abcdef",
      part: 1,
      parts: 2,
      rules_content: [
        { path: "aidlc-org.md", text: "## Testing Posture\n\nTests are first-class.\n" },
      ],
      receipt: "k7q2m9xd",
      next: "aidlc engine orchestrate continue k7q2m9xd",
    },
    {
      kind: "run-stage",
      stage: "domain-design",
      phase: "inception",
      lead_agent: "aidlc-architect-agent",
      support_agents: ["aidlc-aws-platform-agent", "aidlc-design-agent"],
      mode: "inline",
      inline_context_paths: [
        ".claude/agents/aidlc-architect-agent.md",
        ".claude/agents/aidlc-aws-platform-agent.md",
        ".claude/agents/aidlc-design-agent.md",
      ],
      gate: true,
      memory_path: "aidlc-docs/inception/domain-design/memory.md",
      consumes: ["aidlc-docs/inception/requirements/requirements.md"],
      produces: ["aidlc-docs/inception/domain-design/components.md"],
      rules_in_context: [
        "aidlc-org.md",
        "aidlc-team.md",
        "aidlc-project.md",
        "aidlc-phase-inception.md",
      ],
      context_warnings: [
        "Could not read optional knowledge file example.md; fix its permissions.",
      ],
      sensors_applicable: ["required-sections", "upstream-coverage"],
      ceremony: { sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "on" },
      stage_file: ".claude/aidlc-common/stages/inception/domain-design.md",
      next_stage: "Units Generation",
    },
    {
      kind: "dispatch-subagent",
      stage: "code-generation",
      phase: "construction",
      lead_agent: "aidlc-developer-agent",
      support_agents: ["aidlc-quality-agent"],
      mode: "subagent",
      inline_context_paths: [],
      gate: false,
      memory_path: "aidlc-docs/construction/auth/code-generation/memory.md",
      consumes: ["aidlc-docs/construction/auth/functional-design/functional-design.md"],
      produces: ["aidlc-docs/construction/auth/code-generation/code-manifest.md"],
      rules_in_context: ["aidlc-org.md", "aidlc-phase-construction.md"],
      sensors_applicable: ["linter", "type-check"],
      ceremony: { sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "on" },
      stage_file: ".claude/aidlc-common/stages/construction/code-generation.md",
      worker: "code-generation",
    },
    {
      kind: "invoke-swarm",
      units: ["auth", "billing", "notifications"],
    },
    // invoke-swarm carrying the optional repo (the single-recorded-repo case).
    {
      kind: "invoke-swarm",
      units: ["auth", "billing"],
      repo: "repo-a",
    },
    {
      kind: "present-gate",
      stage: "domain-design",
      phase: "inception",
      memory_path: "aidlc-docs/inception/domain-design/memory.md",
    },
    {
      kind: "ask",
      ask_type: "scope-confirm",
      response_route: "next",
      question: "Continue with the proposed bugfix plan?",
      proposed_scope: "bugfix",
      confirm_command:
        "aidlc engine orchestrate next --scope bugfix --request a1b2c3d4",
      compose_command:
        "aidlc engine orchestrate next compose --request a1b2c3d4",
      scope_commands: [
        {
          scope: "feature",
          command: "aidlc engine orchestrate next --scope feature --request a1b2c3d4",
        },
      ],
      choices: [
        {
          label: "Go ahead with the \"bugfix\" plan",
          command: "aidlc engine orchestrate next --scope bugfix --request a1b2c3d4",
        },
        {
          label: "Tailor a plan to this task",
          command: "aidlc engine orchestrate next compose --request a1b2c3d4",
        },
      ],
    },
    { kind: "print", message: "AIDLC framework version 0.0.0" },
    { kind: "error", message: 'Unknown scope: "frobnicate"' },
    { kind: "done", reason: "Workflow complete - all in-scope stages approved." },
    { kind: "parked", reason: 'Workflow parked at "feasibility". Resume with /aidlc --resume.', stage: "feasibility" },
    { kind: "notice", message: "Team Unit fan-out is active." },
    // The classify-round-trip skeleton case: gate is the unresolved sentinel,
    // and the first run-stage of a workflow also carries the conductor persona.
    {
      kind: "run-stage",
      stage: "functional-design",
      phase: "construction",
      lead_agent: "aidlc-architect-agent",
      support_agents: ["aidlc-developer-agent"],
      mode: "inline",
      inline_context_paths: [
        ".claude/agents/aidlc-architect-agent.md",
        ".claude/agents/aidlc-developer-agent.md",
      ],
      gate: GATE_UNRESOLVED,
      memory_path: "aidlc-docs/construction/{unit-name}/functional-design/memory.md",
      consumes: [],
      produces: ["aidlc-docs/construction/{unit-name}/functional-design/functional-spec.md"],
      rules_in_context: ["aidlc-org.md", "aidlc-phase-construction.md"],
      sensors_applicable: ["required-sections"],
      ceremony: { sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "on" },
      stage_file: ".claude/aidlc-common/stages/construction/functional-design.md",
      conductor_persona: "# The Conductor's Craft …",
    },
  ];

  let allValid = true;
  for (const ex of examples) {
    const r = validateDirective(ex);
    if (r.valid) {
      console.log(`${ex.kind}: VALID`);
    } else {
      allValid = false;
      console.log(`${ex.kind}: INVALID - ${r.errors.join("; ")}`);
    }
  }
  process.exit(allValid ? 0 : 1);
}
