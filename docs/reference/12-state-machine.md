# State Machine

This chapter is the canonical reference for AI-DLC's state machines, the audit-event taxonomy, and the rule that connects them — **every state transition has a tool-owned emitter**. A transition is recorded by its owning mutation path, never duplicated by the conductor. Keeping this chapter's tables in sync with the code is enforced by the drift test at `tests/integration/t48-audit-event-emitters.test.ts`. If the doc and the code disagree, t48 fails.

Three nested state machines drive AI-DLC: **workflow**, **phase**, and **stage**. A fourth, independent stream records **session** events emitted by Claude Code hooks. These four streams share the intent's audit trail (the `audit/` shard dir under its record dir, `<record>/` = `aidlc/spaces/<active-space>/intents/<YYMMDD>-<label>/`) but are owned by different code paths, so it's easiest to read them as separate concerns and remember that their timelines interleave.

> **North-star invariant:** TypeScript owns deterministic bookkeeping; the LLM owns judgment. Every audit emission originates in a tool or hook, keeping LLM prose out of the emit path. If you're reading an MD file and see `aidlc-audit.ts append <EVENT>` as a prose instruction, that is a bug.
>
> **Authority binding:** a query never writes, and a guard never deletes evidence. Authority binds to content and attempt, never to issuance identity or event order. The ["Authority invariants" section](#authority-invariants) states both rules and names what they cover.
>
> **Audit-first atomicity:** tools emit their audit entries *before* mutating state. If audit emission fails, the tool throws before touching state — so `audit.md` and the state file never disagree. The ["Audit-first atomicity" section](#audit-first-atomicity) near the end of this chapter spells out the failure modes, plus the two exceptions: audit-of-intent (`WORKTREE_*`, `AUDIT_*`, `MERGE_DISPATCH_INVOKED`) and the audit-**last** DocumentKB catalog events, whose artifact is derived and rebuildable.

---

## Why three state machines

A workflow completes by passing through phases; a phase completes by passing through its in-scope stages; a stage completes when its approval gate closes. Each layer owns a distinct decision:

- **Workflow** — is the overall job running, or done?
- **Phase** — is this lifecycle phase in progress, verified, or skipped because the scope excluded it?
- **Stage** — is the stage being worked on, waiting on the user, being revised after rejection, or complete?

Flattening them into one state field conflates those decisions. Separating them means `/aidlc --status` can answer "what's blocking this workflow?" in one read: workflow `Running`, phase `Active`, stage `[?]` → "awaiting your approval on \<stage\>".

---

## Workflow machine

```mermaid
stateDiagram-v2
    [*] --> Running : WORKFLOW_STARTED
    Running --> Completed : WORKFLOW_COMPLETED
    Running --> Archived : WORKFLOW_ARCHIVED
    Archived --> Running : WORKFLOW_UNARCHIVED
    Completed --> Archived : WORKFLOW_ARCHIVED
    Archived --> Completed : WORKFLOW_UNARCHIVED
    Completed --> Running : SCOPE_CHANGED (a stage added after the last)
    Completed --> [*]
```

<!-- Text fallback: initial state transitions to Running on WORKFLOW_STARTED; Running transitions to Completed on WORKFLOW_COMPLETED; Running or Completed transitions to Archived on WORKFLOW_ARCHIVED; Archived transitions back to the status it came from (Running or Completed) on WORKFLOW_UNARCHIVED; Completed transitions back to Running on SCOPE_CHANGED when the new scope runs a stage after the last one (the work reopens at that stage); Completed is otherwise terminal. -->

**Status values:** `Running`, `Completed`, `Archived`.

A workflow starts when the first intent is created (`aidlc-utility intent-create`, auto-invoked on the first `/aidlc` or via `/aidlc-init`) and ends when the last in-scope stage's approval gate closes. There is no `Paused` status and no `Waiting for Approval` status — approval is a stage-level concern, pause has no UX.

A workflow's `Running` state persists across Claude Code sessions. You start a workflow on Monday, stop the session, resume on Tuesday — the workflow is still `Running`; the *session* ended and a new one started.

| Transition | Trigger | Emitter |
|---|---|---|
| `[*] -> Running` | `aidlc-utility intent-create` | `tools/aidlc-utility.ts` |
| `Running -> Completed` | Final stage outcome reported through `aidlc-orchestrate.ts report` | `tools/aidlc-state.ts` (internal emitter) |
| `Running -> Archived`, `Completed -> Archived` | `aidlc-utility intent archive <name>` (human decision; refused only for claimed team Units of work on the workspace's own repository; team work whose plan is shared archives, and its plan says closed) | `tools/aidlc-utility.ts` |
| `Archived -> Running`, `Archived -> Completed` | `aidlc-utility intent unarchive <name>` (back to the status recorded in `Archived From`) | `tools/aidlc-utility.ts` |
| `Archived -> [deleted]` | `aidlc-utility intent delete <name>` (human decision; the engine asks once first when something would be lost for good) | `tools/aidlc-utility.ts` |
| `[deleted] -> Archived` | `aidlc-utility intent unarchive <name>` once git has brought the folder back: the row its `INTENT_DELETED` record carries goes back in the list, set aside, and the unarchive goes on from the state that commit had | `tools/aidlc-utility.ts` |
| `Completed -> Running` | `aidlc-jump execute` (a redo or backward jump the person asked for on finished work) and `aidlc-jump reopen` (a Unit's step on work whose walk ended on it or a later stage of its phase): the work runs again on the target, the registry row goes back to `in-flight` (finishing again marks it `complete`), and `doctor` reads the later `STAGE_STARTED` or reopen rows as a reopened run, not drift | `tools/aidlc-jump.ts` |
| `Completed -> Running` | `aidlc-utility scope-change` to a scope that runs a stage after the last one: the work reopens at that stage (`[-]`, one `STAGE_STARTED`, the registry row `in-flight`), past any stage skipped with the switch (`--skip`, off the plan with one `RECOMPOSED` row); `doctor` reads a `WORKFLOW_COMPLETED` followed by a later `STAGE_STARTED` as a reopened run, not drift | `tools/aidlc-utility.ts` |

---

## Phase machine

```mermaid
stateDiagram-v2
    [*] --> Pending
    Pending --> Active : PHASE_STARTED
    Pending --> Skipped : PHASE_SKIPPED
    Active --> Verified : PHASE_COMPLETED + PHASE_VERIFIED
    Verified --> [*]
    Skipped --> [*]
    note right of Verified
        At a phase boundary, advance
        emits PHASE_COMPLETED +
        PHASE_VERIFIED + PHASE_STARTED
        (next phase) in one transaction.
    end note
```

<!-- Text fallback: initial state transitions to Pending; Pending transitions to Active on PHASE_STARTED; Pending transitions to Skipped on PHASE_SKIPPED; Active transitions to Verified on PHASE_COMPLETED + PHASE_VERIFIED. At a phase boundary, advance emits PHASE_COMPLETED + PHASE_VERIFIED + PHASE_STARTED (next phase) atomically, chaining Verified back to the next phase's Pending-to-Active transition. -->

**Status values:** `Pending`, `Active`, `Verified`, `Skipped`.

Phase state is tracked in the `## Phase Progress` section of `aidlc-state.md`. Intent creation seeds the section: `Initialization` lands `Verified` (creation completes every init stage before handing off), the first post-init stage's phase lands `Active`, and each later phase lands `Skipped` when the scope leaves it without EXECUTE stages (one `PHASE_SKIPPED` audit row each) or `Pending` otherwise. Phase completion fires both `PHASE_COMPLETED` and `PHASE_VERIFIED` at the phase boundary, then `PHASE_STARTED` for the next one, and the rows flip in the same state write. The section is display-only: routing reads `Lifecycle Phase` and the Stage Progress checkboxes, and `/aidlc --status` recomputes its phase block live.

| Transition | Trigger | Emitter |
|---|---|---|
| seed (`Verified`/`Active`/`Pending`/`Skipped`) | `aidlc-utility intent-create` | `tools/aidlc-utility.ts` |
| `Active -> Verified` | Stage completion/skip reported through `aidlc-orchestrate.ts` at a phase boundary; forward `aidlc-jump execute` | `tools/aidlc-state.ts` (internal emitter), `tools/aidlc-jump.ts` |
| `Pending -> Active` (boundary) | Engine routes after a reported outcome, or `aidlc-jump execute` | `tools/aidlc-state.ts` (internal emitter), `tools/aidlc-jump.ts` |
| `Pending -> Skipped` (jumped over) | forward `aidlc-jump execute` past a whole phase | `tools/aidlc-jump.ts` |
| `Verified/Active -> Pending` reset | backward `aidlc-jump execute` (reset phases with EXECUTE stages) | `tools/aidlc-jump.ts` |
| `Pending <-> Skipped` re-derivation | `aidlc-utility scope-change` / `recompose` (not-yet-reached rows only) | `tools/aidlc-utility.ts` |

At the init→post-init hand-off, `aidlc-utility intent-create` itself emits `PHASE_COMPLETED + PHASE_VERIFIED + PHASE_STARTED + STAGE_STARTED` after the final init stage so the audit trail captures the transition instead of going silent between creation and the first `advance`.

---

## Stage machine

```mermaid
stateDiagram-v2
    state "[ ] Pending" as Pending
    state "[-] Active" as Active
    state "[?] AwaitingApproval" as Awaiting
    state "[R] Revising" as Revising
    state "[x] Completed" as Completed
    state "[S] Skipped" as Skipped

    [*] --> Pending
    Pending --> Active : STAGE_STARTED
    Active --> Awaiting : STAGE_AWAITING_APPROVAL
    Awaiting --> Completed : GATE_APPROVED + STAGE_COMPLETED
    Awaiting --> Revising : GATE_REJECTED + STAGE_REVISING
    Revising --> Awaiting : STAGE_AWAITING_APPROVAL
    Pending --> Skipped : STAGE_SKIPPED
    Active --> Skipped : STAGE_SKIPPED
    Revising --> Skipped : STAGE_SKIPPED
    Completed --> [*]
    Skipped --> [*]
```

<!-- Text fallback: [ ] Pending transitions to [-] Active on STAGE_STARTED. [-] Active transitions to [?] AwaitingApproval on STAGE_AWAITING_APPROVAL. [?] AwaitingApproval transitions to [x] Completed on GATE_APPROVED + STAGE_COMPLETED, or to [R] Revising on GATE_REJECTED + STAGE_REVISING. [R] Revising transitions back to [?] AwaitingApproval on STAGE_AWAITING_APPROVAL (re-entry). Any of Pending / Active / Revising can transition to [S] Skipped via STAGE_SKIPPED. -->

**Checkbox legend (in `aidlc-state.md`):**

| Checkbox | State | Meaning |
|---|---|---|
| `[ ]` | `Pending` | Not started |
| `[-]` | `Active` | In progress |
| `[?]` | `AwaitingApproval` | Stage work done, gate open — user is the blocker |
| `[R]` | `Revising` | User rejected the gate — stage is being revised before re-entry |
| `[x]` | `Completed` | Approved and done |
| `[S]` | `Skipped` | Excluded by scope, skipped via jump, or cut mid-flight |

`[?]` and `[R]` disambiguate two situations that would otherwise both look like `[-]`. On resume, `[R]` tells the conductor to present the prior artifact and feedback before re-entering the gate, instead of re-executing the stage from scratch.

At `[?]`, `orchestrate next` first runs the `present-approval-gate` guard
preflight. A refusal still wins. When the gate's reviewed work changed after
its review and that change is not on record yet (a change the person asked for
at the gate, kept with the review under a relaxed or off Guard Policy), it
hands a `print` naming `report --stage <slug> --result awaiting-approval`
first: that report records the change and says it, with the offer to have it
checked, and the gate is shown once, after it. At a per-Unit stage's gate that
print carries the produced line for the gate's Unit, which the report does not
name; a joint late approval keeps the gate-only step below. Otherwise it re-presents the current gate as
`run-stage` with `gate_only: true` and `gate: true`, not another execution of
the stage body or reviewer. A gate another chat of this clone opened, shown in a
chat that never saw it, starts its `narration` with "This was finished in your
other chat; here it is to approve." (once per chat, only where the host names
its chats; a showing after rule parts is recorded as one in one message is), and
a stage question that chat answers or asks
late (`log answer`, `log decision`; the summary in any chat) records nothing and
names this step, or the gate's Request Changes when the reply asked for a
change. The directive retains `reviewer`, `review_artifact`,
and `review_class` when they were present. `reviewer` and `review_artifact` name
whose existing review the Review brief reads. Present the brief from the
recorded review file and verdict; dispatch no reviewer and request no new
review. A later Review Override, including `none`, does not erase that brief:
gate re-entry uses the paired review completion from the current attempt and
the settings in effect for that review. Reviews from an earlier attempt do not
create a brief for a reviewless gate. This metadata grants no approval and
does not make edited content reviewed. Reviewer iteration settings and the
`reviewer` and `ensemble` protocol modules are absent; a Construction policy, when present, is marked
`completion_only`.
`gate_only` takes precedence over generic completion-only bookkeeping and does
not grant human approval. Team-owned gates retain `unit` and `unit_gate`;
autonomous swarm settlement retains `swarm_settled` and its completion policy.
The same gate-only shape survives rule-delivery `continue` calls. Repeating
`next` leaves the stage unchanged and follows the normal directive republication
rules.

When a per-Unit stage's grid is covered and every Unit it applies to has a
`UNIT_COMPLETED` receipt in the current attempt, the gate beat on the last Unit
carries `build_settled: true`: nothing on it plans or builds, so Code Generation
does not route it through Plan Approval and the plans those Units were built from
are not asked about again. The flag rides along on rule-delivery `continue` calls.
A covered grid without those receipts (a Build-and-Test loop-back over artifacts
alone) is not marked, because that beat can still apply a fix.

Under unit-major with Unit checkpoints off (the field disabled or absent), the
per-Unit stage approvals still due once the whole grid is covered are one
question. The first covered gate carries `approve_together`: the pending block
stages from `directive.stage` on, in run order, the Units, and the engine's
question naming both. It is set only for solo work at the first pending block
stage with at least two stages left; checkpoint-enabled, stage-major, team-owned
and autonomous gates keep their own flow. Opening that gate records the list on
`STAGE_AWAITING_APPROVAL` as `Approves Together`, and the reply's `next_stage` is
the stage after the last listed one; the same row records that stage's slug as `Next
Stage`, from the same computation, beside `Brief Digest`, `Sensor State` and `Open
Decisions` (what the gate asked the person to decide, #2098); `GATE_APPROVED` carries `Brief Digest` (the brief the
person decided on) and `Decisions Accepted Open`. `report --result approved` then approves
each listed stage in order: the first `GATE_APPROVED` carries `Approves
Together`, each later one `Approved Together With: <first stage>` plus the same
`User Input` and person's words. Every stage still passes its own artifact,
summary, reviewer and sensor checks; the first stage that refuses stops the run
there, with the stages before it approved. That stage's later approval needs no
new person turn while no reply, rejection or answer has been recorded since the
approval that listed it, and the latest review of that stage since, if any, is
READY and leaves New or Unresolved only findings of the stage that were open, at the
same severity or a higher one, when the gate of the approval that listed it opened (that
gate's brief listed every listed stage's open findings); after any other review
its own gate is shown, as the one question for it and the stages after it. A rejection approves nothing. A change the person asks
for at that question for one listed stage is `next --stage <stage> --unit
<unit> --change` (or `--every-unit`): the print names `aidlc-jump.ts reopen ...
--via change`, whose Unit-scoped `GATE_REJECTED` carries `Reopen: change`,
`User Input: Request Changes` and the person's words since the question as
`Feedback`. While the gate stays open, `next` routes the reopened Units' steps
first, then shows the same one question again, without the learnings module. A
stage being revised never lists the learnings module again, and `report
--result awaiting-approval` on it names `report --result revised`. At an open
gate, `report --result revised` names `report --result awaiting-approval`, the
re-check an open gate takes after a change, with the person's blocking-sensor
override kept; at the one late gate for stages approved together it names
`next`, which shows that one question again. Either changes nothing on record.

| Transition | Trigger | Emitter |
|---|---|---|
| `Pending → Active` | Engine routes after the previous reported outcome | `tools/aidlc-state.ts` (internal emitter) |
| `Active → AwaitingApproval` | `aidlc-orchestrate.ts report --stage <slug> --result awaiting-approval`; reviewer-bearing stages require a fresh terminal receipt before gate opening | `tools/aidlc-state.ts` (internal emitter) |
| `AwaitingApproval → Completed` | `aidlc-orchestrate.ts report --stage <slug> --result approved --user-input "Approve"` | `tools/aidlc-state.ts` (internal emitter) |
| `AwaitingApproval → Revising` | `aidlc-orchestrate.ts report --stage <slug> --result rejected --user-input <text>` | `tools/aidlc-state.ts` (internal emitter) |
| `Active → Revising` | The same rejected report when gate-open recovery is needed | `tools/aidlc-state.ts` (internal emitter) |
| `Revising → AwaitingApproval` | `aidlc-orchestrate.ts report --stage <slug> --result revised`; reviewer-bearing stages require a fresh post-rejection terminal receipt before gate re-entry | `tools/aidlc-state.ts` (internal emitter) |
| `{Active,Revising} → Skipped` | `aidlc-orchestrate.ts report --stage <slug> --result skipped --reason <text>` | `tools/aidlc-state.ts` (internal routed-skip emitter) |
| `AwaitingApproval -> Skipped` (plan row SKIP) | The same skipped report, only when the stage's plan row now says SKIP (the person said the work is a new project while Reverse Engineering waited at its gate); the gate closes as skipped, never as approved | `tools/aidlc-state.ts` (internal routed-skip emitter) |
| `Pending → Skipped` | Scope composition or `aidlc-jump execute` | `tools/aidlc-utility.ts`, `tools/aidlc-jump.ts` |
| `{Pending,Active,Revising} -> Skipped` (unit-major walk) | `aidlc-orchestrate.ts report --stage <directive.stage> --unit <directive.unit> --result skipped --reason <text>` (at the walk's first stage, the person's own skip with no `--unit` runs it for the beat's unit and each unit that still owes the stage), or a forward jump that moves the unit in flight on (`aidlc-jump.ts execute --units <unit> --stages <steps>`), once no unit owes the stage (each unit skipped or kind-vacuous) | `tools/aidlc-state.ts` (internal `skip --unit` emitter; one `UNIT_SKIPPED` per unit) |

The `approved` report owns the full post-gate transition: it emits
`GATE_APPROVED + STAGE_COMPLETED`, then routes to the next in-scope stage,
emitting `STAGE_STARTED` plus any `PHASE_*` events at boundaries. On the final
in-scope stage it emits `PHASE_COMPLETED + PHASE_VERIFIED +
WORKFLOW_COMPLETED` and sets Status=Completed. The conductor does not call
state lifecycle verbs before or after reporting.

**Routed skip.** `report --result skipped` is accepted only on the main
workflow with an explicit nonblank `--stage` and `--reason`, when the named
stage is declared `execution: CONDITIONAL` (a stage of any kind when the
reason is the one the engine's skip step names for a stage the person asked
to skip, `the person asked to skip it`), equals `Current Stage`, and is
Active or Revising, or AwaitingApproval when its plan row now says SKIP or
the reason is that token (a gate the person's own decision made moot; under
Unit-by-Unit Construction the Units' files for it stay as they are). With
that token and `--message <id>` naming the message the person asked for the
skip in, the `STAGE_SKIPPED` (or `UNIT_SKIPPED`) row's Reason is the token, a
colon and their words; a message that does not prove leaves the reason as
given and refuses nothing. Such a
report naming a stage that is not `Current Stage`, while no Unit walk step is
in hand (Construction stage by stage, for one), skips nothing and returns a
`print` step: `next --skip <slug>` when the person asked
to skip it, whose plan change decides whether the skip can be made, or plain
`next` to do the step. A skip of
a pipeline stage that rests on reuse alone (every repository kept on its
current-attempt `ARTIFACT_REUSED` row, no scan receipt), other than the
person's own skip and an unattended run, also needs the person's answer to the
stage's question on record (`QUESTION_ANSWERED` since the stage started): while
that question is open the step shows it, and after their answer names the same
skip report for a keep and the stage's scan for a scan; with no answer on record
the step says how to record one; nothing is skipped until then. It runs
before
artifact, per-unit, and ensemble-evidence guards because a justified skip owes
no completion evidence. The engine invokes the internal skip transition with
its routing marker: the transaction preserves `[S]`, emits exactly one
`STAGE_SKIPPED`, never emits `STAGE_COMPLETED`, and either starts the next
stage (including boundary events) or completes the workflow. If onward routing
fails, recovery leaves the skipped marker and cursor at the same stage so the
route can be retried without duplicating the skip event. `report --single
--result skipped` is rejected.

Under `Construction Iteration: unit-major` (solo Unit ownership), `Current
Stage` stays on the first per-unit block stage while the walk directs one
`(stage, unit)` beat at a time, and a stage's condition is judged for that
unit. While the walk is on a beat, a skip must name that beat's stage and unit
(`--unit` is required), under the same CONDITIONAL and reason rules (a stage
of any kind when the person asked to skip it), and it covers that unit only.
The one skip that names no unit is the person's own skip (the engine's reason)
of the walk's first stage, which is Current Stage itself: it is the person's
skip for every unit from here, so `report` runs the same transition for the
beat's unit and then each unit that still owes the stage, and a unit that
already did the stage keeps that work for the stage's approval.
The internal `skip --unit` transition emits one `UNIT_SKIPPED` receipt at the
unit's `Run floor`, so the unit owes the stage nothing in this attempt
(outputs, review, summary, and its Construction checkpoint alike, as for a
kind-vacuous unit), the walk moves on, and every other unit still gets the
stage. A unit that skipped every step that writes its code owes no
Construction checkpoint at all: the walk goes on to the next unit, and no
stage approval waits on it. A forward jump inside the per-unit steps moves
only the unit in flight on the same way, on the solo walk and on a team main
that works every Unit itself, the first unit before any unit has finished work
included: `aidlc-jump.ts execute --units`
runs this transition for each step the walk would stop that unit at before the
target, also for a step reopened behind its stage approval, whose checkbox and
Current Stage stay as they are. When some units did the stage and others
skipped it, the stage completes through its normal gate, presented on the last
unit that did the work, with one line per skipped unit and its reason. Only
when no unit owes the stage any more is it marked `[S]`: a later block stage in
place with one conditional `STAGE_SKIPPED`, or the Current Stage through the
routed skip above. With Construction checkpoints, a Unit checkpoint keeps such a
stage in its `Stages`, so an approval given before the last skip still matches,
but its `GATE_APPROVED` / `GATE_REJECTED` row leaves the stage out of `Gate
Stages`, so Request Changes at a checkpoint does not reopen a stage that is
`[S]` for every unit. A unit whose files for the stage are already written cannot
be skipped, and under unit-major a Current Stage skip outside a beat is refused
once any unit has that stage's files, unless the plan no longer runs the stage
(the person changed scope): that skip goes through and the units' files stay as
they are. Any other refused skip names the step (and unit)
that can be skipped in its refusal, and offers a skip command only where
following it drops no unit's written work; otherwise it says to continue with
the workflow's entry command.

Team-owned Units (`Unit Ownership: team`) skip the same way, on the step the
team walk hands out: the beat is the claimed Unit's first unsettled block stage,
read from the one walk `next` routes, before or after `unit start`. The
transition writes only the Unit's `UNIT_SKIPPED` receipt (with its claim's
`Attempt Generation`): the stage's checkbox is derived from every team's Units,
so it is never marked or routed in the claimed checkout. The walk asks no
summary, review or gate for that step (a Unit claimed with the unit-end rhythm
leaves it out of its one gate's checks, and out of `Gate Stages` unless it is
Code Generation, where that gate sits, which its rows name in `Skipped Stages`
so a Request Changes there leaves it skipped), the Unit's row shows it `[x]` like a
stage its kind writes nothing for, the receipt travels with the published
work, and pin takes the stage as one the Unit owes nothing: no documents,
review, receipt or per-stage gate (for Code Generation, no plan or Plan
Approval either). Pin's evidence lists it under
`stages_skipped` with its reason (left out of `stages_completed`), and the
merge gate step's `skipped_steps` line has the agent say it in the merge
question. A step the person skipped on main before any team claimed the Unit
(their skip with no Unit named, recorded for each Unit with no `Attempt
Generation`) is the claim's too: `unit claim` writes the same `UNIT_SKIPPED`
receipt for its attempt, at the floor main's row was read against, so the
claimed checkout, which reads only its own attempt's rows, does not hand the
step out again, and pin reads it as skipped with the person's reason.

**Artifact guard (issue #366).** Every report outcome that marks a stage `[x]`
runs a deterministic artifact check before completing it, so a stage cannot be
marked complete without evidence of work on disk. A stage that declares
`produces[]` must have at least one of those artifacts present under the active
intent's record dir or its per-unit Construction directories. A codekb stage
is stricter: every registered repository directory must contain the full
declared `produces[]` set; single/unrecorded intents use the one resolved
codekb directory. `workspace_requires: true` also looks for source-work evidence
outside `aidlc/` and the harness dir: in the workspace, in the intent's recorded
repos, in child repos and worktrees found when the check runs, in the linked
worktrees of each of those, in checkouts the workspace's git does not track
(those found when the check runs count only where the review can see their
code change, so not in a harness folder or outside the project), and in the
source changed since the stage attempt began. When it finds none,
Guard Policy off lets the work carry on with one recorded line; otherwise the
agent's own first report is refused and its second puts the approval question
to the person with that line (`SOURCE_WORK_NOT_FOUND`), unless no approval
would be the person's reply after the gate. A failure writes nothing else. Optional outputs
do not participate. For `produces_kinds`, units whose kind prunes the required
set to zero owe no artifact; any applicable unit remains strict. Bypass with
`AIDLC_SKIP_ARTIFACT_GUARD=1`. The same switch also bypasses the review logger's
required-output existence check; without it, a stage-level review of a
per-Unit stage requires every authoritative Unit's applicable required outputs.
When no authored Unit DAG exists but the current attempt has merged Bolt rows,
the stage-level review fingerprint instead enumerates exactly those merged
Units. A Bolt merge is proven, not asserted: `aidlc-bolt complete --merge`
emits `BOLT_COMPLETED` before the state and audit merges run, so a slug-backed
(worktree) attempt counts as merged only once a matching later `AUDIT_MERGED`
receipt confirms the merge sequence landed on main; a name-only, non-worktree
Bolt's `BOLT_COMPLETED` remains terminal. A completion still awaiting merge
evidence stays on the open path, a slugless completion cannot close a
slug-backed attempt, and a later fragment-cleanup `BOLT_FAILED` cannot erase a
confirmed merge. `AUDIT_MERGED` itself carries no reviewer authority: a
same-second row in another audit shard never makes a review request, verdict,
or receipt ambiguous. An open Bolt remains on the ordinary stage-level fallback
path because
its Unit artifacts still live outside the main tree. Merging that Bolt changes
the fingerprint domain and intentionally invalidates an earlier stage-level
receipt until its exact pending ordinal is rebound with `--retry-pending`.
Per-Unit receipt filtering still recognizes both open and merged Units. A Unit
may belong to both sets when an older attempt merged while a newer attempt
remains open; merged membership drives gate demand and stage-level
fingerprinting, while the union drives receipt filtering.

**Reviewer gate guard (issue #551).** A reviewer-bearing stage cannot enter
`AwaitingApproval` through `gate-start` or `revise` until its configured
reviewer has a fresh terminal `REVIEW_COMPLETED` receipt. The same receipt
remains mandatory on all four completion paths, with one exception: the
person's own approval (reported with their reply since the question) goes over
a review that was requested in the current attempt and has no verdict yet
(at Code Generation too, when that review is the recovery pass of changed
source), and `GATE_APPROVED` then carries `Review: not finished`. So does the person's
approval over a verdict that is the reviewer module's NOT-READY fallback (no
reviewer gave it); that fallback satisfies the receipt as before, under every
Guard Policy. The gate a report backfills
for that approval (`gate-start --recovered --person-approves`) opens the same
way, only after such a reply. A review never requested, a recovery review in
flight, a result that could not be verified, a review whose content changed
after its verdict, and a project whose memory locks Guard Policy strict keep
the review required. Re-reporting an already-open
gate re-runs these guards without writing a duplicate transition. A rejection
reported directly from `Active` moves to `Revising` without fabricating a
`STAGE_AWAITING_APPROVAL` row. Synthetic transition tests that deliberately
isolate another guard may set
`AIDLC_SKIP_REVIEWER_GATE_GUARD=1`; this bypass applies only to gate opening,
never to `approve`, `advance`, `finalize`, or `complete-workflow`. The adjacent
summary-confirmation test bypass is
`AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD=1`.

**Summary inputs and reviewed outputs.** When a stage declares
`summary_confirmation` (`required` or `if-present`), declared artifact names
ending in `-questions` are writable human inputs. A file's review manifest entry
is `summary-input:sha256:<digest>`, computed by `summaryInputReviewFingerprint`:
after normalizing line endings, it masks only the canonical summary-confirmation
`[Answer]:` value that is blank, `Looks correct`, or `Request changes`.
Trailing HTML comments are retained. Answer masking uses the parser-backed
`visibleMarkdownLines` projection shared with summary confirmation and Plan
Approval tag selection; answer-looking text inside code examples, comments, or
raw HTML blocks is never masked, and raw HTML content never supplies a control
tag.
There must be exactly one confirmation section and one matching answer line;
an absent or ambiguous match leaves the full normalized content bound. All
other question answers, summary prose, comments, and sections remain bound.
`missing` and `not-file` remain distinct manifest entries. Required-file
presence and safe capture checks still apply, and snapshots retain the actual
question bytes for swarm record merging.

The review-freeze hook permits these question writes so the human Q&A protocol
can proceed. Only confirmation bookkeeping preserves the review fingerprint;
substantive changes invalidate the review's content binding. Other produced
artifacts remain bound to their reviewed bytes and protected by the
terminal-receipt freeze. An explicit `review_artifact` naming a questions
artifact is the exception: that artifact remains fully byte-bound and frozen,
including its confirmation answer.

Reconfirming identical content in the same attempt preserves the summary
authorization and does not require rewriting already-authorized outputs.
A gate rejection alone also preserves that authorization and the outputs'
descent; review receipts still follow their own rejection boundary. A
`Request changes` answer at the summary checkpoint withdraws the active
summary authorization.
Changed confirmed content still requires the normal recovery sequence: obtain
the human's confirmation, regenerate or re-save outputs under that authorization,
and obtain the required fresh review. Use the offered lifecycle remedy to reopen
frozen outputs; editing a questions file does not authorize editing those outputs
or approve a plan. Existing Change Control rules continue to govern eligible
drift separately.

Terminal review recording rechecks current summary confirmation and output
admission, as review requests do. A matching fingerprint alone cannot certify
a review after the human withdrew confirmation or while outputs lack the
required authorization. For `if-present`, once a summary-confirmation decision
or confirmation has participated in the current attempt, deleting the questions
file does not remove that obligation: the missing-file check refuses.

The `Bun.markdown` CommonMark/GFM parser changes visibility, not the raw-content
digest algorithm or review receipt format. Identities for unaffected documents
are unchanged. Older review receipts remain usable when recomputation matches;
only a different fingerprint requires the existing re-save / re-review recovery,
with parser-semantics changes as a possible cause. Stored evidence is not
rewritten; the migration grants no approval or extra review allowance.

**Code Generation completion waits for its plan.** While the plan behind Code
Generation does not let it build (no plan yet, not approved, sent back, or
changed since its approval under strict), `report --stage code-generation` with
`awaiting-approval`, `revised`, `completed`, or `approved` while no gate is open
answers with a step and changes nothing: "The code plan is not approved yet: run
`next` and follow the step it prints." So does `unit complete --stage
code-generation` for a Unit whose own plan waits, and `report --single --stage
code-generation` closing an isolated run whose plan waits, whose step names that
run's own `next --stage code-generation --single --scope <the scope it started
with>`, since a bare `next` routes the main workflow and, with no workflow, `next`
takes the default scope. The plan's approval is judged
as the build judges it (`codeGenerationCompletionPlanWaits`, over
`codeGenerationExecutionAllowed`): a current receipt, plan approval off (the
scope, the person, or the machine switch `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1`
where it is trusted, read as `next` reads it), or a lowered Guard Policy
building an approved plan that changed. It is read for each target the report
covers (the zero-Unit target, the Unit named, or the Units with Code Generation
work), never from the step marker, so the gate shown again after a review, once
its opening retired the build step, goes through. A Unit whose completion or
skip is recorded is not judged again, so a Testing Contract that reads stale
since (an update) never holds the gate. Nor does a Testing Contract that moved
after the build was reviewed, such as a testing practice the person kept at the
learnings step: a Code Generation `REVIEW_COMPLETED` row records the contract in
force (`Testing Contract`; not in a swarm worker's checkout, and a delegated approval
never reads it, so such a Unit's completion is held for a moved contract), and while the target's terminal review (the one the
freshness check keeps) still covers the work and was recorded under the plan's
own contract, the completion reads the approval against that contract. `next`
then hands over the finish, not the build: the step after the review for the
zero-Unit target, the Unit's completion for a Unit. A write the build would make
is still refused, and the refusal names that `next`. A "Review the plan" the
person asks for before the gate still goes back to the plan, and the completion
waits for it, with a step that says the person asked to see the code plan again
(not that it is unapproved) and names the same `next`. A contract that moved
before the review moved while the build ran, and under strict that build still
waits for the plan. The person's answer at the open gate and
the remedy they picked at the recovery question are theirs and are not held. The
check runs after the stage's own completion checks, so their refusals keep their
words.

**Ensemble evidence gate.** On a `mob` or `subagent`-with-supports stage, the
report path refuses `awaiting-approval`, `revised`, and `approved` while a
declared support agent's contribution file
(`<stage>/contributions/<agent-slug>.md`) is missing or lacks its
`**Collaborator:**` identity-marker first line — the deterministic proof the
ensemble actually convened. Each file keeps the work of the dispatch that
wrote it: the reviewer-scope hook refuses a write to it from another dispatch
of the same agent unless that one was sent after the writer finished or again
after a message of the person's that gave no decision, the writer's chat ended or
started again after its last write, or Guard Policy `off` lowers the check
(Claude Code and Codex; see [Hooks](06-hooks-and-tools.md)), so with the check up
a duplicate dispatch cannot replace it. A settled autonomous swarm is exempt (its per-unit
convergence ledger is the evidence); `report --single` checks stage-level
evidence only. On `mode: pipeline`, the same report outcomes and every direct
completing transition require an ordered, current-attempt
`PIPELINE_LINK_COMPLETED` receipt for every lead/support link. Multi-repo
reverse engineering requires a complete chain per scanned repo; a current-attempt
repo-scoped `ARTIFACT_REUSED` row with `Decision=keep` exempts a reused repo.
Isolated rows carry `Workflow: single-stage:<slug>` and are accepted only while
the complete graph-declared Reverse Engineering artifact set remains valid and
the store remains `CURRENT`;
while `modify`/`redo` rows do not. A rejection, jump, or later stage start resets
the main-workflow evidence, and isolated `--single` link rows never satisfy it. Bypass with
`AIDLC_DISABLE_ENSEMBLE_EVIDENCE=1`, intended only for recovering a
legitimately-run stage whose contribution files or in-flight link receipts were
lost.

**Source freshness and per-unit attribution (#629/#646/#662).** On a
`workspace_requires` stage, every terminal review still carries the workspace-
global `Source Fingerprint`; the newest modern binding is normally the outer
post-review-mutation boundary on all four completion routes. The receipt also
names the listing the reviewer saw (`Source Listing`), so when only AI-DLC's own
files moved since then (an AI-DLC update; the set `aidlcOwnedSourceKey` names)
the review still holds and nothing is said, and a relaxed or off line names
only the files outside that set. A path the `exclude` list of the
`.aidlc-source-paths.json` its walk reads (the repo root's, or a recorded
checkout's own) now leaves out of the walk is left out of that compare as it is
from the baseline compare below, so a cache excluded after the review is no
change either, before or after the one recovery review; a strict refusal names
the paths that did move. A receipt without the field, or whose listing is not on
this machine, is compared by fingerprint as before. Per-unit receipts
add `Unit Source Fingerprint`, which binds the bytes of the unit's strict
`source-manifest.json` and the current content of every exact/directory claim
(CRLF text read as LF, see the stage protocol's line endings rule).
Directory admission ignores Git-ignored descendants explicitly left out by the
repo root's `.aidlc-source-paths.json` `exclude` list, using the same boundary
as completion. Registered `paths` entries take precedence over `exclude`;
ignored descendants still inside that boundary retain the existing refusal.
An unreadable registry grants no exemption, and exact ignored-file claims
retain their existing admission rules.
Receipts are evaluated newest-first, so a newer validated claimant may shield
an older receipt for an intentional shared path. An uncovered edit, deletion,
or new path in an exact/directory claim invalidates only the owning unit and
enters that unit's one bounded `stale-receipt` recovery. A Construction
checkpoint reads the same receipts: when every claimed path that moved since a
Unit's review now holds exactly the bytes a newer review in the attempt recorded
for a path it claims (`unitSourceAttributed`), the checkpoint binds that Unit's
reviewed source, so another Unit's own reviewed build keeps an approved
checkpoint approved, and any other change asks again. Such a change, one no
review recorded, puts the Unit in `unitSourceMoved` under every Guard Policy.
With checkpoints on, the logger grants that Unit its one `stale-receipt`
recovery for it, and under `strict` the checkpoint carries the request as
`rereview`, so the code is re-checked before the person is asked once (a
document edited after its review is re-checked the same way). Under
`relaxed` and `off`, which the checkpoint reads through
`guardPolicyAcceptsChanges` as the receipt scan does, a moved path or an edited
reviewed document is an accepted change: the checkpoint binds the Unit's
reviewed source and documents, keeps its approval or readiness, and one
`CHANGE_ACCEPTED` row names what changed. The first later step that records
changes writes it: a review request or completion of that stage, or that Unit's
checkpoint `verify`, which returns the line as `change_notices`. Where the
review a Unit keeps was taken before its build (`Before Build` on its request's
row), `next` first names one review of the work as it is now, once the build has
started and something changed. For a
Unit-bound receipt the scan names only the Unit's own paths and leaves out the
workspace-wide `Reviewed source` line, since the whole workspace also moves
with another Unit's own build. A person's checkpoint approval after a re-check,
or a new attempt they start for the Unit (their Request Changes at its
checkpoint or its team gate, or the Unit's step started again), opens a fresh
one (`unitRecheckReopened`; the Unit's progress reports the recovery unspent
again), so every later edit is re-checked and asked about once and every redo's
changed code is reviewed. A new attempt does so with checkpoints off too,
wherever a Unit's attempts are its own (a team's Units, or Units built one at a
time), and there a Unit with no re-check of its own has not used one.
The same holds with reviews off: the Unit's `GATE_APPROVED` row records
`Approved Evidence` (each stage's artifact and source fingerprints, and up to
50 claimed paths with their entries), and under `relaxed` and `off` a stage no
review re-checks keeps those values in the checkpoint fingerprint, so the
approval stands. Its one `CHANGE_ACCEPTED` row (Checkpoint `construction-unit`)
is written by the next checkpoint's `verify` or the Construction stage's own
check, and names the changed paths when the kept listing still reproduces the
approved source fingerprint. The approval question's `DECISION_RECORDED` row
records the same values as `Asked Evidence`, so a change made after the question
and before the person answers keeps what they were shown: under `relaxed` and
`off` their `approve` records it, writes the one `CHANGE_ACCEPTED` row and says
it in its `change_notices`. Under `strict`, or for an approval recorded before
`Approved Evidence` existed, the Unit is asked about again. A scope change after
a Unit's approval keeps it too, under every Guard Policy: the new plan's stage
list, review cap or walking skeleton changes the checkpoint's identity, so the
Unit stays approved while its latest checkpoint row is that `GATE_APPROVED`,
a `SCOPE_CHANGED` row follows it, no jump or Unit start, pause, skip or
rejection for that Unit follows it, and each stage the plan still runs for the
Unit holds the artifact, source and run floor its `Approved Evidence` recorded.
The same rule keeps the fingerprint of a checkpoint question asked before the
change (its `DECISION_RECORDED` row's `Asked Evidence`), for the same kind of
checkpoint: its verification and the open question still match, so the
person's one answer records the approval.
The Unit and batch checkpoint fingerprints hold the record folder as a path
from the project with forward slashes, so an approval made on Linux or macOS
counts on Windows and the other way round. An approval Windows recorded with
backslashes before still counts.

`WORKFLOW_STARTED`, `STAGE_JUMPED`, and a `workspace_requires`
`STAGE_STARTED` record content-addressed source-listing baselines. After every
applicable unit has fresh modern evidence, completion compares baseline to the
current listing. Under Guard Policy strict it refuses any changed
application-source path outside the fresh claims union; under relaxed or off it
records those paths once as `CHANGE_ACCEPTED` (checkpoint `review-receipt`) and
names them to the person in one line. A path Git ignores that is neither
tracked at HEAD nor registered in `.aidlc-source-paths.json` is left out of that
comparison: a source manifest refuses it as review evidence, so no Unit can
claim it (build output or a test run's record the project's `.gitignore` keeps
out of Git). It stays in the fingerprint and listing. A path the repo root's
`.aidlc-source-paths.json` `exclude` list leaves out of the walk is left out of
that comparison too, by path alone (a nested repository's own entry included)
unless a registered path names it or lies under it, so an exclude written after
the stage started does not read as deletions; each repo root reads its own
registry, and the registry file itself is AI-DLC's own, no Unit's to claim.
Unit-major Construction always uses the workflow/jump
boundary because source work can precede its late `STAGE_STARTED`. Equal-second
cross-shard rows that would decide a boundary or newest claimant fail closed
instead of trusting shard filename order.

A rejection resets review and run-floor accounting but never replaces that
completion baseline: otherwise any unclaimed path present at rejection would be
grandfathered into the next attempt. When the prior attempt has a validated
`SWARM_SOURCE_MERGED` chain, `GATE_REJECTED` carries only its final
`Prior Accepted Source Fingerprint`, with the `Prior Accepted Source Listing`
its landing kept when it has one. The next attempt's first source merge must
start from that aggregate, while completion continues to compare against the
original stage-entry baseline. With the listing, a change only to AI-DLC's own
files since then (an AI-DLC update) does not stop that merge, and a change to
the person's source names their files; a rejection without it is compared by
fingerprint, and one whose listing is not on this machine carries on under every
Guard Policy with the stage-start record's one line, recorded once as
`CHANGE_ACCEPTED` at the `swarm-batch` checkpoint against that aggregate.

There is one narrowly bounded reconciliation of the global boundary: if an
unclaimed baseline change — addition, modification, or deletion — is fully
reverted, completion may proceed only when the effective baseline snapshot is
present and valid, every applicable unit still has a fresh modern unit binding,
and the baseline-to-current delta contains zero unclaimed paths. This proves
that the transient unclaimed change is gone. Any ordinary post-review edit,
stale or legacy unit binding, missing evidence, or remaining unclaimed delta
still takes the normal global-first refusal path.

The fingerprint and canonical per-path listing come from one bounded filesystem
walk, independent of repository metadata and Git executable availability.
Ordinary and ignored application bytes, external source-symlink targets, and
workspace-roof files remain bound, apart from AI-DLC's own `aidlc.settings.json`
and `aidlc.settings.local.json` there. Framework state, exact sensor caches, VCS
metadata, dependency/cache directories or symlinks, unregistered
`build/`, `coverage/`, `dist/`, `logs/`, `target/`, and `tmp/` directories or
symlinks, unregistered `bin/`, `obj/`, and `out/` directories or symlinks
beside a `.csproj`, `.fsproj`, or `.vbproj` file (the .NET build outputs), and
the unregistered directory or symlink a package manager fills beside its
manifest (`vendor/` beside a `composer.json` or `go.mod`, `Pods/` beside a
`Podfile`, `deps/` and `_build/` beside `mix.exs`, `flutter_sdk` and `versions/`
beside fvm's `.fvm/fvm_config.json`, which itself stays bound, `.dart_tool/` beside
`pubspec.yaml`, `bower_components/` beside `bower.json`, `.bundle/` beside a
`Gemfile`, `.stack-work/` beside `stack.yaml`, `.build/` beside a
`Package.swift`, NuGet's `packages/` beside a `packages.config`, or beside a
`.sln` or `.slnx` solution when a folder in it holds a restored `.nupkg`, and
`packages/` inside a `.nuget/` folder) remain outside the source boundary.
Elsewhere those names stay bound, because Node and Rails `bin/` scripts,
hexagonal `adapter/out/` packages, the submodules C projects keep under
`vendor/`, and a JS monorepo's `packages/`, beside a solution too, are real
source. Bundler's `vendor/bundle` is not excluded:
Rails keeps real source in `vendor/assets`, so `vendor/` beside a `Gemfile`
stays bound. Evidence recorded before one of these directories left the boundary
still matches until something outside them changes: the listing kept with it,
less what the boundary leaves out today, is compared with today's. A directory
left out beside its manifest counts so only while the manifest and
`.aidlc-source-paths.json` are as they were then, and a registered path in it is
still compared; for .NET outputs and NuGet's `packages/`, where the registry of
then cannot be told, today's is asked instead. Where that listing is not on the
machine, evidence on the whole project from before .NET outputs left the
boundary matches until the source or those outputs change, and other evidence
from before no longer matches. A unit approved without a review, or reviewed on
a release before 2.11.1, keeps no listing of the whole project, so for it a
directory beside its manifest is not left out, NuGet's `packages/` apart. fvm
3.0.0 to 3.0.6 writes no
`fvm_config.json`, so its link is still followed there, and an `exclude` entry
for `.fvm` (below) leaves it out; the small `release` and `version` files newer
fvm writes in `.fvm/` stay bound.

Real source beneath a conditional generated-output directory, including binary
or extensionless source, can be declared in root `.aidlc-source-paths.json`,
and a machine-local tree or file no shipped name covers (a local indexer's
cache, an in-tree build output) can be excluded there:

```json
{"version":1,"paths":["dist/worker.js","build/source"],"exclude":["tools/.indexer"]}
```

`aidlc engine source leave-out|keep <path> --message <id>`
(`tools/aidlc-source-list.ts`) writes an entry of `exclude`, or takes it out, when
the person says that the path is not their code or that they want it checked
again. `leave-out` records one `CHANGE_ACCEPTED` row with their message for each
approval that holds the path's files: that of a plan that may be built while Code
Generation is open, and that of a Unit approved where no review checks its stage
again and whose files hold something under the path. Its `Changed` is the path, and
for that approval alone the files under it are no change while the list leaves them
out (`leftOutInTheirWords`, `tools/aidlc-swarm-source.ts`). An entry written by hand
has no such row, and its files are named as any change is.

Both lists are optional. An excluded path and everything under it leave the
boundary, the swarm Source Commit keeps HEAD's copy of it, and a registered
path beneath it still wins (it is bound, its excluded siblings are not).
A file HEAD or the worktree's own index tracks under one of the conditional
names (`build`, `coverage`, `dist`, `logs`, `target`, `tmp`) is the project's
code, not build output. When a Bolt worktree changed, deleted or added (to its
index, `git add -f` included) one since the commit the Unit started from (the
base prepare recorded, or the commit its HEAD shares with the branch it lands
on where it has taken in more of that branch since; never the project
checkout's HEAD as such, which may be on another branch), committed or not,
and no registered path covers it and no other rule leaves it out (AI-DLC's own
paths, a registry `exclude`, a .NET or dependency output folder, a file
excluded by name), `swarm check` refuses, and so does `swarm finalize`, which
runs it before it writes the Source Commit. A change that is not committed
would not land; a committed one would land with no review having seen it.
`worktree merge` refuses the same way for a file that differs from the Source
Commit (an edit, or a commit, after finalize). A committed change put back on
disk but not committed still counts, since the commit would land; a
never-added file there counts when the Unit's source manifest names it by name
(a folder entry does not claim the build output under it); an edit under
`assume-unchanged` or `skip-worktree` counts, and so does a same-size edit in
the second the index was written; a tracked symbolic link with one of those
names counts as well; and a change to the executable
bit alone counts where `core.fileMode` is on (never on Windows). A file whose
bytes and mode are what Git would check out is untouched, whatever a
line-ending rule or filter makes of it, and an untracked Git repository a build
cloned there is output. The refusal names the files (ten, then how many
more), says the call is the person's, and, when someone attends the run,
gives both ways on (a run nobody attends names the files for its report and
stops): list the files
(past ten, their folders) in the `.aidlc-source-paths.json` at the root of the
Unit's worktree, with its existing entries
(`{"version":1,"paths":["src/web/build/tool.ts"]}`; it lands with the Unit, so
the Unit's source manifest lists it, and for a folder every file under it) and
run the check, the review and finalize again, or leave the files out with `git
restore --staged --worktree` (from the start commit for a committed change,
from the Source Commit at a landing; for a submodule, a `git submodule update`
after it, and `git update-index --no-skip-worktree` before it for a
skip-worktree file), `git rm --cached --ignore-unmatch` for a new file (committed or not), and past ten
files the same two on their folders where nothing else there differs, taking
a never-added file off the source manifest, and at the check committing that
where the change was committed. The worktree stays. A bypassed convergence
and `AIDLC_SKIP_SOURCE_FRESHNESS=1` skip the landing's check, as they skip the
fingerprint. The boundary and the fingerprint do not change; untracked output
under those names stays out as before.
Registered paths are content-bound regardless of encoding and are included in
the canonical listing and autonomous swarm Source Commit. Absolute, traversing,
framework, sensor-cache, and dependency/cache paths are rejected. Missing
registered repositories contribute an explicit marker. A file that disappears
while the walk runs is left out, as the next walk would leave it, and a file
still being written is read again a few times; past that, unreadable, unstable,
over-budget, or malformed boundaries remain `unbindable` and fail closed under
Guard Policy strict. Under relaxed or off, source that cannot be bound or read
now, a Unit's reviewed-source snapshot or written review missing on this
machine, and a Unit manifest that claims a path after its review keep the
recorded verdict: the review counts, the person hears one line, and the change
is recorded once as `CHANGE_ACCEPTED`. Under strict, a Unit's written review
missing on this machine keeps its recorded verdict the same way at the close of
a Code Generation built side by side once every batch is approved
(`constructionCheckpointGaps` finds none open): the batch checkpoint already
holds that review. Under every policy, the passes of one build of a Unit whose
written reviews are not on this machine are said and recorded together, once:
the row's `Recorded` is the digest of the latest such pass (a pass that reaches
this machine only later is said once more). A Unit sent back (`GATE_REJECTED`)
or built again (`BOLT_STARTED`) keeps no written review missing on this machine,
and no change to its documents, for its earlier review: from then on neither
line is said and neither row is written for that review.

Migration is deliberate: a pre-upgrade workflow with no baseline skips the
unclaimed check, and a fieldless per-unit receipt retains the #629 global
policy. A present but `unbindable` or corrupt modern baseline/unit snapshot,
and a missing unit snapshot, fail closed under strict. A stage-entry baseline
missing on this machine (a fresh clone) skips the unclaimed check with one line
under every Guard Policy; under relaxed or off a corrupt one does the same, and a
missing unit snapshot keeps the unit's verdict. An attempt's first swarm landing reads that baseline by the same
rule: when it is missing on this machine, or corrupt or `unbindable` under relaxed or off, the merge starts from
the main checkout as it is, says the one line, and records it once as `CHANGE_ACCEPTED` at the `swarm-batch`
checkpoint with `Recorded: (stage start unavailable)`, which every later reader of the merge chain takes as that
attempt's opening link; under strict a corrupt or `unbindable` one stops the merge, naming a restart of the stage,
which takes the snapshot again, and, with the person's go-ahead, Guard Policy relaxed for this piece of work. A
baseline written again with the same listing (the restart's, while the main checkout has not changed since, or a
review's or a landing's) puts the right bytes back over a corrupt copy at its address: bytes that hash elsewhere,
a file that cannot be read, or an empty folder; another listing's whole entry, a folder holding anything and a
link there still stop. When a memory layer holds strict, the
stop names that layer's file in place of the go-ahead, which the person can give once that file changes; stage
completion's stop names the restart and, under such a layer, the same file. `AIDLC_SKIP_SOURCE_FRESHNESS=1` bypasses both global and
per-unit checks; missing/invalid-manifest receipts explicitly record
`Unit Source Binding Bypass: true`, so the switch must be present again at
completion. In a modern Bolt, finalize also verifies the attested base-to-
worktree footprint is a subset of the reviewed manifest claims before the
settled-swarm stage-level exemption applies. Under a relaxed or off Guard
Policy a Unit's manifest that changed after its review, and files the Unit
changed outside its manifest, keep the review: finalize records each once as
`CHANGE_ACCEPTED` and returns its line in the Unit's `change_notices`. Swarm
prepare likewise keeps parent source that moved after Plan Approval (generation
start records it and says it), as the single-agent build does. A move after the
review only in files Git ignores and HEAD does not track, unless registered in
`.aidlc-source-paths.json` (a test run's output), read against the listing the
review's request kept, is no change under any Guard Policy: finalize says and
records nothing and binds the reviewed fingerprint, and when finalize found
nothing else the landing reads the same rule. On any Guard
Policy prepare leaves AI-DLC's own files out (an AI-DLC update the person took),
and the files Git ignores and does not track in the checkout that holds them,
with what such an ignored link leads to (`aidlc-swarm-source.ts`, the one rule
the landing and completion compares read too): they need not be committed
before the worktrees fork, and under `strict` they are no reason to approve the
plan again; it refuses only when the person's own files moved since the
approval and since the build's last verified source, compared as a landing
compares it, or when no listing is on record to tell (a rejection an earlier
release wrote).

Swarm footprint verification and immutable Source Commit creation apply the
same boundary. A file Git ignores that neither the Unit's HEAD nor the commit it
started from tracks, unless registered in `.aidlc-source-paths.json`, rides no
Source Commit and is no write the Unit has to claim. Clean-filter raw-byte
replacement is restricted to exact
filesystem-included regular paths, so excluded generated or framework files
cannot re-enter after shaping. In a Bolt worktree the Source Commit keeps the
base commit's `aidlc.settings.json` and `aidlc.settings.local.json`, so a
setting changed or committed there after review never lands unreviewed; the
merge names each such file in a note (and in `notices` in its JSON) and says to
record settings in the person's own checkout. New-submodule recovery shares one 30-minute
cumulative deadline and a 32-proof cap across the entire `finalize` call, with
each recovery command capped at fifteen minutes and the remaining cumulative
time. These limits apply alongside the ref-count, refspec-size, recursion, and
materialized-checkout bounds. `AIDLC_SKIP_SOURCE_FRESHNESS=1` disables the
check; a bypassed finalize records `Source Freshness Bypass: true`, and merge
must repeat the same switch.

**Gate-revision backstop.** If the conductor revises an artifact at an open
gate without first reporting rejection, the `approved` report reconciles the
missing `GATE_REJECTED` + `STAGE_REVISING` pair before completion when audit
evidence proves an artifact write after a post-gate human turn and before the
person's later, approving turn, with no review of the stage recorded between
that write and that turn. The backfilled rows carry `Recovered: true`;
reviewer writes before the human turn do not count, a write after the
approving turn carries out the approval, so it is not a revision, and a write
a stage review read before the person answered is the one their approval
stands on (a per-Unit review clears no write). Reviewer-bearing stages persist `[R]` after that recovered
rejection and require a fresh review plus the normal `revised` report before
the gate can reopen. Bypass with `AIDLC_SKIP_REVISION_BACKSTOP=1`.

**Archive (issue #980).** `aidlc-utility intent archive <name> [--reason <text>]` retires an in-flight intent the team will not finish, or hides a completed one from the default listing. Under the workspace lock it emits `WORKFLOW_ARCHIVED` into that intent's own audit shard first, then flips the state file's `Status` to `Archived` (keeping the Status it replaced in `Archived From`) and the `intents.json` row to `archived`; the record dir, its artifacts, its audit shards, and any Bolt worktrees are never moved or deleted. A subsequent `next` on that record (a stale per-user cursor or session binding) emits a terminal `done` naming `intent unarchive`, so retired stages never resume by accident; `park` refuses an archived workflow the same way it refuses a completed one. Archiving is refused only for a team-owned intent with claimed Units. An intent with Bolt worktrees archives and the output names them; their `Bolt Refs` stay in the state file, Bolt start, complete, and merge refuse until unarchive, and doctor still counts them as active forks. `intent unarchive <name>` reverses the field writes, restoring `Completed` / `complete` when `Archived From` says `Completed` and `Running` / `in-flight` otherwise, and emits `WORKFLOW_UNARCHIVED`; a `--reason` given to it is not recorded, and the output says so. The default `intent` listing hides archived rows (`--all` shows them; `--json` always carries every row), the creation gate ignores them, and the lone-record fallback never resolves one implicitly.

**Repo set.** `aidlc-utility intent add-repo <name>` and `intent remove-repo <name>` change which sibling repos a piece of work records (`intent set-repos <name,...>` sets the whole list, or with `--all` keeps it, and marks the row `repos_named`, the person's set, as `intent create --repos` does), for work that already records at least one, and for work that records none while Construction has not started (work with none treats the workspace folder itself as its repo; `workspace reclassify` also records its first repos); once Construction has started such work records no repos, and add-repo names `intent add-checkout` instead. `add-repo --path <folder>` records a repo where the person said it is, writing its `repos.json` entry first. A repo `add-repo` names that is not on disk yet is cloned first, by workspace-sync's own clone and install: into a `.aidlc-workspace-sync-txn-*` staging folder (ignored by the managed `.gitignore` block) with no lock held, then moved into place under the workspace lock with its `repos.json` entry and the refreshed `.gitignore` block and `aidlc.code-workspace`; a failed clone records nothing (set-repos never clones; it names `add-repo`). Under the workspace lock, then the intent lock, the command emits `INTENT_REPOS_CHANGED` into that intent's own shard first (fields `Added` or `Removed`, `Repos`, the set after the change, and for an add the optional `Cloned From`, `Listed At`, `Reason`, `Person Words` and `Source Baseline Addition`; a repo the work already records that is cloned because it is not on disk is a row with `Cloned` and no `Added`), then rewrites the `intents.json` row. The name must pass the repo-name rule and the folder must carry a real `.git` entry (a committed folder shaped like a repository is refused and its config never read); the last recorded repo cannot be removed, unless the project folder has a real `.git` entry itself and the repo is a folder the project's `.gitmodules` lists (at any stage) or Construction has not started (the row then records no repos, and the work is on the workspace folder again; the line names no add-back, since `add-repo` serves work that records repos). `remove-repo` on work that records none changes nothing and says so. At creation (`startingRepoSet`, which `workspace reclassify` uses too), discovery leaves out every folder the project's `.gitmodules` lists when the workspace scan, read with those folders and every other repo found left out and without the `.gitmodules` signal (`detectWorkspace` with `ownCodeBeside`), still finds existing code; an explicit `--repos` is kept as named. There is no Units Generation cut-off: `unitsRepoChange` compares the set Units Generation was last approved with (the current set with every later `INTENT_REPOS_CHANGED` row undone) against the current set; under `relaxed` or `off` the command records the difference as `CHANGE_ACCEPTED` (checkpoint `units-generation`) and says one line, and under `strict` the next `next` asks once (`ask_type: units-repos`) and records it after any reply. `Source Baseline Addition` names a snapshot of the added repo's files at the add: a stage-entry `Source Baseline` taken before that row, which lists no file of the repo, gains them (the latest addition for a repo wins), so the repo's existing files are never a stage's unclaimed change, and a repo no longer in the work leaves the baseline as it leaves the walk; a snapshot missing on this machine reads as a missing baseline. A repo the work records that such a baseline lists nothing of and that was cloned since by git itself (no `add-repo`, so no addition) joins it as the commit the clone checked out holds it, which the first entry of the repo's HEAD reflog records, so anything changed or committed there since is still a change, but a file as the remote branch holds it, pushed or pulled, is nobody's change; a repo whose reflog records no clone joins nothing. Every reader of the repo set (`intentRepos`) follows the row at once: Reverse Engineering's required artifacts resolve per recorded repo, so a finished run reads as stale for a repo with no CodeKB, and a Unit source manifest naming the repo is accepted.

**Last repo off.** When `intent remove-repo` takes off the last repo a piece of work records (a submodule of the project), its `INTENT_REPOS_CHANGED` row carries `Source Baseline Addition` too: a snapshot of the workspace folder's files at the remove. The work then walks the workspace folder, which reads that repo's files at the folder's own paths, so a stage-entry `Source Baseline` taken before the row keeps them there as they were, and gains from the snapshot only what the walk before it never read (the folder's other directories and the submodule's own entry), as it was at the remove. A file nobody changed is then no stage's unclaimed change, and a changed one is named once. A path a Unit's source manifest claims never joins from the snapshot: the Unit's own write there is its claim, not a file the person had. A row with no snapshot (one an earlier release wrote, or a folder that could not be listed) still compares the repo's files across the change; the folder's other files then read as they would without it.

**Link added during the work.** A link at the workspace root (or in any folder the walk reads) that a stage-entry `Source Baseline` does not list, such as one to a sibling repository kept outside the project, joins that baseline at the stage close from the Units' own starting listings (the files as each Unit's Code Generation found them on this machine), when every Unit has one here and every one lists the link: a path under the link joins as those listings hold it when they all agree on it, so a file nobody changed is no unclaimed change, and one that moved between two Units' starts, or after, is still named. A link that appeared during a Unit's work, or one any Unit's listing lacks, reads as new, as before; a link gone by the close joins nothing. A repo of the work's own list (`repos.json`, or `intent add-repo`) that the baseline holds no file of, because its folder was not there yet when the baseline was taken and no addition or clone brought it in, joins the same way, from the Units' own listings of that repo.

**Recorded checkouts.** `aidlc-utility intent add-checkout <path>` records a checkout the work's code is kept in where the source walk does not reach it (a worktree in the harness folder, such as Claude Code's `.claude/worktrees/`, or one outside the project), and `intent remove-checkout <path>` takes it out again. Unlike `add-repo` it works for work that records no repos. The path is relative to the project or absolute; the folder must carry a real `.git` entry, a folder inside `aidlc/` or `.aidlc/` is refused, and a folder the review already reaches is left as it is. Under the workspace lock, then the intent lock, the command emits `INTENT_CHECKOUTS_CHANGED` first (fields `Added` or `Removed`, `Path` and `Checkouts`), then writes the intent's per-clone `.aidlc-engine/source-checkouts.json`: each checkout's label (its folder name, made unique with a number), its path as typed and its real path. A Unit review request records the checkout one of the Unit's claims lies in the same way, before its binding, and says so in its `Checkouts Recorded` field. The record is the only thing read: the audit row carries the path as text, and a teammate's clone, with no record, walks as before. The one source identity walks each recorded checkout as a root of its own (AI-DLC's own records and harness folder inside it left out, as at the root), its files listed as `<label>@checkout/<path>`, so the review binds it, a change there after the review is a stale review, and the source-work check finds the code there; an empty record leaves every fingerprint as it was.

**Park (issue #365/#367).** `aidlc-orchestrate park` writes a `Parked` / `Parked At Stage` runtime marker (via `aidlc-state.ts park`, which emits `WORKFLOW_PARKED`) without advancing any stage; a subsequent plain `next` re-emits a terminal `parked` directive and the Stop hook lets the turn end, so a long workflow can pause across sessions instead of rubber-stamping the remaining stages to reach `done`. A change the person types over the parked work (another scope, `--skip` or `--add`, a setting, or `compose`) is made while the work stays parked, and the one line they read says it is still paused and that `/aidlc --resume` picks it back up. `/aidlc --resume` clears the marker (`unpark` emits `WORKFLOW_UNPARKED`) before continuing. An unattended autonomous Construction run (`Construction Autonomy Mode: autonomous`) refuses to park: both the tool and the Stop hook's `parked` allow decline under autonomous mode, so the loop keeps moving with no human to resume it. The one exception is a stop the person asks for. Who asked is the conductor's reading of their words: `park --person-asked` (or `--park` on the approval or answer they gave) says so, and the tool proves only that a reply from them is on record since the last decision. Then the park is attended (`parkWorkflow` in `aidlc-state.ts`): it records `Parked By: person`, which the Stop hook honors under autonomy too, and their words on the park row; `unpark` clears it. The run's own approvals after their message, every answer, and one decision of theirs recorded on that message (or a later one from the same chat) do not use it up; a second decision does. A grant of autonomous Construction on that same message (`bolt set-autonomy --mode autonomous --message <id>`) does not use it up for the stop either, so "Continue automatically from here, but stop after this unit" parks as theirs, in either order, and the work resumes on autonomous; the grant still uses the message up for every other read, and a grant that names an earlier message, or none, uses it up for the stop too (`messageReach`'s `stop` read, #4493). The turn read is this chat's when the engine and the turn both name one. On a host whose hooks can miss a reply (its `hookActivation` names one), or in a chat the engine can name none of whose messages reached the record (its hooks are off, or its prompt hook never runs), a park the person asked for in an attended session is recorded as theirs even with no reply on record, and its result carries a note saying so; with every hook off on a host whose shell names no chat (Cursor, opencode, Copilot) the engine cannot name it, and the stop is still refused. A park without `--person-asked` is the conductor's own: gated work is paused with no `Parked By` and no words on the row, so `--status` never says the person stopped it, and under autonomous Construction nothing is parked and the conductor gets its next step as a `print` (carry on, or park with the flag when the person did ask). `AIDLC_UNATTENDED=1` always refuses.

A park the person comes back to carries on. Once they have spoken after it (a `HUMAN_TURN` after the latest `WORKFLOW_PARKED`), a bare `next`, such as a bare `/aidlc` in the same chat, names the unpark and carries on instead of re-emitting `parked`, and words passed to `next` are read as on active work; the agent's own loop, whose stop came from the reply before the park, and the Stop hook's probe still get `parked`.

### Construction checkpoint verification timeout

`aidlc engine bolt checkpoint --unit <unit> --kind unit --action verify --timeout-ms <milliseconds>`
sets the execution budget for this invocation. The
default is 1,800,000 milliseconds (30 minutes). The override must be an integer
from 1 through 2,147,483,647 and applies to each execution when verification
reruns a check that updated its own evidence. It is accepted only with
`--action verify`; it does not change the approved command or evidence identity.
`aidlc engine swarm check` and `swarm finalize` take the same `--timeout-ms`, with
the same default and range, for each run of the command in a Unit's worktree.
A swarm run stopped at its limit reports `reason: "error"` with a `detail` that
says so; unlike checkpoint verification, it does not retire the command's process
group.

On timeout, verification kills its owned process group on POSIX, or its process
tree using `taskkill /T /F` on Windows, and waits for bounded cleanup before
reading output and recording the failed proof. It reports completed cleanup or
explicitly reports incomplete cleanup; neither outcome counts as a passing
verification. A watcher in the owned POSIX group also retires it when the
verifier is killed with SIGKILL. Its started proof stays unfinished and unverified.
Independently detached processes are outside the POSIX process
group. SIGINT, SIGTERM and SIGHUP received by the POSIX verifier are forwarded
to that group. Children that ignore the stop are forcibly retired after a short
grace period, and the proof records an interrupted, failed verification. Signal
handlers are removed after execution and cleanup. Cleanup can add up to four
seconds beyond the execution budget.

### Revision loop

```
report awaiting-approval  →  [?] AwaitingApproval
          ↘ report rejected  →  [R] Revising  (Revision Count += 1)
                   ↓ report revised
                   [?] AwaitingApproval
                   ↘ report approved  →  [x] Completed
```

`Revision Count` lives in the state file and increments on each rejected
report, across the whole workflow. The revision-loop escape hatch counts per
stage instead: the conductor offers Accept as-is when the reply that shows the
gate (`report --result awaiting-approval` or `revised`) carries
`accept_as_is: "offered"`, after 3 change requests at the same stage's gate
(`"next-revision"` one request before, with its pre-note; stage-protocol.md),
and reports the person's pick as they made it. That reply carries the stage's
own count as `revision_cycle`, and `/aidlc --status` shows it as
`revision N of 3`: the `GATE_REJECTED` rows at its gate (one Unit's, at a Unit
gate) since it was last approved or freshly reopened (`stageRevisionCycles` in
`aidlc-lib.ts`, read from the audit trail, so a park keeps the count).

When a revision changes a reviewed output or bound question content on a stage whose directive
carries a reviewer, the conductor re-runs the `stage-protocol-reviewer.md` §12a step before
reporting `revised` (stage-protocol Part 0). The engine verifies the fresh
terminal receipt before accepting the `revised` report and re-opening the gate.

---

## Session stream (hook-owned, independent)

Session events are emitted by Claude Code hooks, not by AI-DLC tools. A session is a single Claude Code conversation; a workflow is a long-lived directory state. The relationship is many-to-many — one workflow can span multiple sessions, one session can touch multiple workflows — so the streams are independent by design.

| Event | Emitter | Trigger |
|---|---|---|
| `SESSION_STARTED` | `hooks/aidlc-session-start.ts` | `SessionStart` with `source=startup` or `clear` |
| `SESSION_RESUMED` | `hooks/aidlc-session-start.ts` | `SessionStart` with `source=resume` |
| `SESSION_COMPACTED` | `hooks/aidlc-validate-state.ts` | `PreCompact` — fires at compaction time so it's captured reliably |
| `SESSION_ENDED` | `hooks/aidlc-session-end.ts` | `SessionEnd` |

Kiro IDE 1.1.14 runs no `SessionStart` hook in a new chat, so its adapter runs
the same session-start hook from the chat's prompt: `source=startup` on a chat's
first prompt and `source=resume` on a prompt that returns to an earlier chat.
See [kiro-ide-hook-payload.md](kiro-ide-hook-payload.md).

Session hooks check for the active intent's `aidlc-state.md` (under `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/`) before emitting. If no such file exists (no active AI-DLC workflow in the cwd), the hook exits silently without writing to any audit log. Session events exist to annotate an active workflow's timeline — a session in a directory with no workflow has nothing to annotate.

### Compaction awareness

`aidlc-state.ts resume` scans the audit tail for the latest `SESSION_COMPACTED`. If no stage activity (`STAGE_STARTED`, `STAGE_COMPLETED`, `GATE_APPROVED`, `SESSION_RESUMED`, `RECOVERY_COMPLETED`) follows it, resume returns `compaction_pending: true` and the conductor surfaces a three-option prompt (continue / review / restart) before proceeding. `RECOVERY_COMPLETED` is emitted by `acknowledge-compaction` once the user picks an option, satisfying the activity gate so subsequent compactions detect a fresh boundary.

---

## Audit event taxonomy

**145 events**, grouped below into 20 categories (the canonical `audit-format.md` registry splits the same 145 into 27 - the grouping is presentational, the event set is the invariant). Each event's permitted tool or hook emitters are listed below. `GUARD_POLICY_SET` has distinct mutation and effective-memory-observation paths; neither duplicates the other's emission. Events pre-registered for an upcoming release have an Emitter cell reading `Reserved (v0.4.0 PR N)`, `Reserved (v0.5.0 PR N)`, or `Reserved (v0.6.0 PR N)`, and a retired event name that is still read but never written reads `Reserved (retired name)`; both are skipped by the drift test's forward check. The drift test `tests/integration/t48-audit-event-emitters.test.ts` enforces forward/reverse/tertiary/pairing/MD-MD consistency between this chapter's tables and the code.

### Workflow lifecycle

| Event | Emitter | Notes |
|---|---|---|
| `WORKFLOW_STARTED` | `tools/aidlc-utility.ts` | Mandatory first event on every intent creation |
| `WORKFLOW_COMPLETED` | `tools/aidlc-state.ts` |  |
| `WORKFLOW_PARKED` | `tools/aidlc-state.ts` | `park` - workflow parked mid-flow for a later session; no stage advanced |
| `WORKFLOW_UNPARKED` | `tools/aidlc-state.ts` | `unpark` - park marker cleared on explicit `--resume` re-entry |
| `WORKFLOW_ARCHIVED` | `tools/aidlc-utility.ts` | `intent archive <name>` - in-flight or completed intent retired to `Archived` / `archived`; record and audit shards preserved; written to that intent's own shard |
| `WORKFLOW_UNARCHIVED` | `tools/aidlc-utility.ts` | `intent unarchive <name>` - archived intent returned to `Running` / `in-flight`, or `Completed` / `complete` when it was archived complete |
| `STATE_UPGRADED` | `tools/aidlc-state-upgrade.ts` | the engine's state read - a record an earlier State Version wrote (7, from 2.1.x to 2.3.0) brought up to the current one in place: renamed stages, their record folders, the state as it was kept beside it |
| `INTENT_REPOS_CHANGED` | `tools/aidlc-utility.ts` | `intent add-repo <name>` / `intent remove-repo <name>` / `intent set-repos <name,...>` (`Added` and `Removed` list every name, `Named` says the set is the person's) - a repo added to or removed from a piece of work, at any stage (work that records none only before Construction) (an add may carry `Cloned From`, `Listed At` (the folder `--path` wrote into `repos.json`), `Reason`, `Person Words` and `Source Baseline Addition`; a clone of a repo the work already records is `Cloned` with no `Added`); written to that intent's own shard |
| `INTENT_CHECKOUTS_CHANGED` | `tools/aidlc-utility.ts` | `intent add-checkout <path>` / `intent remove-checkout <path>` - a checkout recorded for the work's review, or taken out again; written to that intent's own shard |
| `INTENT_DELETED` | `tools/aidlc-utility.ts` | `intent delete <name>` - archived work taken out of the project; written first to the space's own shard, carrying the work's registry row, from which unarchive puts it back in the list |

### Phase lifecycle

| Event | Emitter | Notes |
|---|---|---|
| `PHASE_STARTED` | `tools/aidlc-utility.ts`, `tools/aidlc-state.ts`, `tools/aidlc-jump.ts` | First fire in init; subsequent fires at stage-tool phase boundaries |
| `PHASE_COMPLETED` | `tools/aidlc-utility.ts`, `tools/aidlc-state.ts`, `tools/aidlc-jump.ts` | Paired with `PHASE_VERIFIED` at every forward boundary; a backward jump writes only `PHASE_STARTED` |
| `PHASE_VERIFIED` | `tools/aidlc-utility.ts`, `tools/aidlc-state.ts`, `tools/aidlc-jump.ts` | Always paired with `PHASE_COMPLETED` |
| `PHASE_SKIPPED` | `tools/aidlc-utility.ts`, `tools/aidlc-jump.ts` | One per scope-excluded phase, emitted at intent creation; one per phase the plan runs that a forward jump passes over |

### Stage lifecycle

| Event | Emitter | Notes |
|---|---|---|
| `STAGE_STARTED` | `tools/aidlc-state.ts`, `tools/aidlc-utility.ts`, `tools/aidlc-jump.ts`, `tools/aidlc-orchestrate.ts` | Internal route marks `[ ]` → `[-]`; isolated `next --single` rows carry `Workflow=single-stage:<slug>` and `Scope`, so completion uses that attempt's summary-confirmation policy rather than the main workflow's, and `Kept Copy`: the record folder, `<record>/archive/<time>-<slug>`, its start copied the stage's existing files to, or `none` when the work's record held none. An open attempt whose start has no `Kept Copy` (started by an earlier version, or its copy failed) makes the copy at its next `next --single`, in a folder named for that start, and appends nothing. With no work selected, the words typed with the run are kept, key shapes masked, in `single-stage-request/<slug>.json` in the space's own record (committed, as a piece of work's `project-description.json` is) and the row carries their `Request SHA-256`; `project-description` returns them while that run is open, and other words typed with the same stage start it over with them, as a setting typed differently does. Legacy isolated rows without Scope retain confirmation-on behavior. |
| `STAGE_AWAITING_APPROVAL` | `tools/aidlc-state.ts` | Internal emitter for `report --result awaiting-approval` / `revised`; recovered rows carry `Recovered=true`; an authorized blocking-sensor override records sensor ids, optional detail paths, and evaluation reasons; a `revised` re-entry carries `Review Kept: <the rejection's timestamp>` when the person's Request Changes changed nothing of the stage (no review asked or recorded since, and the review it was made on still covers the documents and source byte for byte, `unchangedChangeRequest`): the gate comes back with that review as it stands, and the rejection starts no new review attempt (`keptReviewRejections`, read by the review window, its accounting and the brief's invalidation view). A change request that changed something starts the new attempt as before, so its review runs before the gate. On a `mode: subagent` stage (Code Generation, Practices Discovery) a gate for which the record holds no row of the lead agent sent or finished since the stage's work began (no `SUBAGENT_DISPATCHED` or `SUBAGENT_COMPLETED` row naming it since the newest `WORKFLOW_STARTED`, `STAGE_JUMPED` reaching the stage, or, stage-major, its `STAGE_STARTED`; a rejection is no boundary, so a revision made in the chat after the lead's work adds no field) carries `Lead Agent On Record: no`. The record is read as for `Reviewer Finished Before Verdict` (#943): on a host that declares `agentFinishRecorded` (Claude Code), or elsewhere when every helper sent since the boundary came back and none was the lead; a delegated worktree, a swarm, a background agent sent since, or a completion that names no agent adds no field. An absent field says nothing either way. Nothing is refused (#4692). |
| `STAGE_COMPLETED` | `tools/aidlc-state.ts`, `tools/aidlc-utility.ts` | Internal emitter for a completed/approved report; never paired with a skipped report |
| `STAGE_REVISING` | `tools/aidlc-state.ts` | Internal emitter paired with `GATE_REJECTED` after a rejected report |
| `STAGE_SKIPPED` | `tools/aidlc-state.ts`, `tools/aidlc-jump.ts`, `tools/aidlc-utility.ts` | Exactly one per `[S]` transition; the main-workflow report path routes onward atomically. A scope change that skips the current stage before it started, or a stage waiting for approval, writes `[S]` with `Skip Kind: scope-change`; the next `next` routes past a current one through `report --result skipped`, which adds no second row |
| `STAGE_JUMPED` | `tools/aidlc-jump.ts` | Records the destination slug on `--stage`/`--phase` jump. Backward jumps also bind the concrete changed upstream artifact paths and the downstream artifact/review paths invalidated by the reset. It starts a new attempt (run floor, review and summary attempts, Unit checkpoint approvals, source baseline) for its `Target` and every stage after it in the stage graph, the stages it resets; a stage before the `Target` keeps its attempt, so a jump back to Code Generation keeps each Unit's Functional Design (`stageJumpReaches`). A row with no `Target` the graph knows reaches every stage. A reset stage's questions file keeps its answers; the earlier attempt's summary answer in it is cleared when the next step for that stage is emitted, so the summary is confirmed again once. |
| `STAGE_DEFINITION_CHANGED` | `tools/aidlc-orchestrate.ts` | A finished stage AI-DLC itself now does differently (an update, a plugin turned on, the team's own stage edit) while nothing of the person's work changed. Written once the next step was said (never by a rules part or a read-only probe); that step carries a `change_notices` line only when the stage now needs an input it did not need when it ran. `Validation Basis` is the stage's receipt for its new definition and stands in for its completion receipt from then on; `Details` is the line said, or that nothing was. |
| `STAGE_OUTPUT_AMENDED` | `tools/aidlc-orchestrate.ts` | A finished stage whose only change is to its own documents' content, made before the person's next message after the one its approval names (`Message Id`), with no decision since that names another message or none. Written once the next step was said, which says nothing about it (never by a rules part or a read-only probe), under every Guard Policy. `Validation Basis` is the stage's receipt for the files as they are and stands in for its completion receipt from then on, so a later edit is raised as usual; `Details` says the receipt was renewed. |
| `SOURCE_WORK_NOT_FOUND` | `tools/aidlc-state.ts` | Code Generation's source-work check (`workspace_requires`) found no new code where it looked; the row names where (`Looked In`) and what the check did (`Outcome`): `told the agent` (the agent's first report in this attempt refused), `put to the person` (the approval question went to them with the note) or `stood aside` (Guard Policy off). One row per outcome per attempt (`Run floor`); never written by the engine's read-only probes. |
| `SHARED_INPUT_AMENDED` | `tools/aidlc-unit.ts` | The owner of a shared plan approved a team's change to an input, or changed one themselves (`amend` at the home), or a build took that amendment in: one row per finished stage that used the input, whose `Validation Basis` stands in for the stage's receipt as `STAGE_DEFINITION_CHANGED` does; fields `Stage`, `Validation Basis`, `Input`, and at the home `Proposed By` (a team's change) or `Message Id` (the lead's own), with `Person Words` |

### Gate decisions

| Event | Emitter | Notes |
|---|---|---|
| `GATE_APPROVED` | `tools/aidlc-state.ts`, `tools/aidlc-unit.ts gate` | `User Input` records the choice the conductor read from the person's reply, as it passed it. On a stage approval (`tools/aidlc-state.ts`), `Person Reply` carries their own words, every reply of theirs since the last decision (a grant of autonomous Construction, which uses up the message it was set on, is one) and since the stage started (except one an answer on record already names, under autonomous Construction too, unless it is the latest) as the message record keeps them, when the engine knows which chat ran the command, and `Message Id` names the latest of those messages (or the one `report --message` named), with `Message Ids` naming every one of them, oldest first, when there are several; when it does not, only the `Message Id` of the one chat that replied, in this machine's own shard (nothing when several did); a Unit merge gate carries neither. On reviewer-backed gates, the same atomic row stores `Left open` for every open finding in the engine-owned list the person approved without naming, `Approved autonomously` when Construction approved on its own, or `Changed after review` for one whose Location names a path that changed after that review with no finished review since (also one on a document in AI-DLC's own record, whose changes the list names only when the engine recorded the write, or whose Location names no file AI-DLC can find; every open finding when the change names no paths or more paths than it lists), and, for one the person's approval named on `report` or a checkpoint's `--action approve`, what they said, whatever else holds: `Fix requested` (`--fix-finding <review-artifact>#R-NN`), `Accepted risk` (`--accept-finding`), `Rejected: <reason>` (`--reject-finding`) or `Reopened: <reason>` (`--reopen-finding`); only `Accepted risk` and `Rejected: <reason>` are a decision, so with any other value the finding stays open for the next review. At the one question for several stages, each finding flag goes with the listed stage whose open finding it names (one the first stage's own findings select is its own), and one that names two findings, a closed one or none is refused before anything is approved. A Unit's checkpoint approval and a swarm batch's approval record their own Units' findings; a stage's approval nobody gave records none that a Unit's own approval recorded, and a Unit approval that records none (an earlier release wrote it, or nothing was open) stands for its own decision only on a finding whose review finished before it, and one a review raised afterwards, such as a reviewer that finished after the person approved the Unit as it is, is recorded as `Approved autonomously`. Each version 1 disposition keeps its existing artifact, ID, fingerprint, and status fields, with optional decided-at severity and reviewed record path/digest additions that attach the decision to the paired review. Unit merge gates also bind Pinned OID, Attempt Generation, Strategy, and Target branch. An approval of a `mode: subagent` stage for which the record holds no row of the lead agent sent or finished since the stage's work began carries `Lead Agent On Record: no`, read as on `STAGE_AWAITING_APPROVAL`. |
| `GATE_REJECTED` | `tools/aidlc-state.ts`, `tools/aidlc-unit.ts gate`, `tools/aidlc-jump.ts reopen` | At a stage gate, `Feedback` holds every reply of the rejecting chat since the last decision (a grant of autonomous Construction, which uses up the message it was set on, is one) and since the stage started (except one an answer on record already names, under autonomous Construction too, unless it is the latest), as the message record keeps them: each message verbatim, in order, a bare pick (`Request Changes`, `2`) and a question included, and `Message Id` names the latest of them (or the one `report --message` named), with `Message Ids` naming every one of them, oldest first, when there are several. A reply that is only a question box's pick of Request Changes (one of the choices the box offered, nothing typed beside it), with no reason of the conductor's own beside it, is not recorded: the report's step asks what should change and ends the turn, and their answer is then the feedback, with the pick. A typed reply is the conductor's to read, and is recorded as the report passes it. Like `HUMAN_TURN`, this is the prompt text the harness delivered to the hook for that chat; it does not authenticate who typed it. The conductor's `--feedback`/`--reason`, when it says something else, is kept in `Conductor Summary`, and `STAGE_REVISING` carries the same `Feedback`. With no recorded words (a harness that passes no prompt text or session, a message too long to keep, autonomous Construction), `--feedback` captures the rejection reason. Explicit `--reject-finding <review-artifact>#R-NN=<reason>` values, on a rejected report or a checkpoint's `--action reject`, store `Rejected: <reason>` for open findings. Explicit `--reopen-finding <review-artifact>#R-NN=<reason>` values reopen only `Resolved (reviewer)` findings, and one ID cannot appear in both flags. A swarm batch's rejection records them on each of its Units' rows. The version 1 disposition additions record decided-at severity and the reviewed record when available. Generic revision feedback changes no finding decision. Gate rows without dispositions change no finding. Unit merge gates bind the same pinned transaction fields. A row `aidlc-jump.ts reopen` writes carries `Reopen`: `jump`, `redo` for a Redo on re-entry (the person asked to redo that Unit's step, not to change it at a gate), or `change` for a change they asked for (`--via change`, from `next --stage <stage> --unit <unit> --change`: at the one late question, a recovery question's Request Changes for one Unit's step, or a re-entry jump the conductor read as a change): Feedback holds their words, `Message Id` (and `Message Ids` when there are several) the messages they came in, User Input is Request Changes. When the reopen moved Current Stage back from a later stage (Build and Test, say), each of its rows also carries `Moved From` with that stage: the move writes no `STAGE_STARTED`, and the Kiro IDE audit-sync hook keeps Current Stage on the reopened step by this field. On work whose walk ended on the reopened stage or a later one of its phase (Units built one at a time, the stages after Code Generation skipped), the reopen also puts the work back to Running on that stage, as a redo or backward jump does, so `next` takes the named Units' step again; only they start it over. `doctor` reads such a reopen after the `WORKFLOW_COMPLETED` as a reopened run, not drift, and a change asked for there (`--via change`) keeps the person's words from their messages kept beside the finished record since the finish, in order, with their ids (`Message Id`, and `Message Ids` for several). |

Under `Unit Ownership: team`, these rows additionally carry `Unit`, `Gate
Scope`, and `Gate Stages`. Per-stage approval settles only that `(stage, Unit)`;
unit-end approval settles the Unit chain. A Unit-tagged rejection floors
lifecycle and review receipts only for that Unit (all Gate Stages for unit-end,
except a stage the row names in `Skipped Stages`);
legacy Unit-less rows retain stage-global behavior.

### User interaction

| Event | Emitter | Notes |
|---|---|---|
| `DECISION_RECORDED` | `tools/aidlc-log.ts` | Fires before a non-gate `AskUserQuestion` so options are captured; carries the question's `Question Id`, `Question Type`, `Question Shows` and `Question Chat` (as `STAGE_AWAITING_APPROVAL` does for the gate) |
| `QUESTION_ASKED` | `tools/aidlc-orchestrate.ts`, `tools/aidlc-plan-approval-ask.ts`, `hooks/system-install.ts` | The engine handed out one of its own questions that has no row of its own when asked (the code plan question; a question `next` asks; the Construction autonomy offer on a run-stage, `autonomy-choice`, kept under one id until `bolt set-autonomy` answers it or Construction Checkpoints are turned off; the go-ahead for a system install the guard held), once per question, with its `Question Id`. Its `Question Chat` is read by `next` with the `QUESTION_SHOWN` rows (`shownHere`) |
| `QUESTION_SHOWN` | `tools/aidlc-state.ts`, `tools/aidlc-orchestrate.ts`, `tools/aidlc-plan-approval-ask.ts` | A question still open was shown in a chat that had not seen it as it stands (the gate reported or shown again, an engine question handed out again, a question the agent asked shown again; a chat that saw it before it changed, and a command that names no chat after one that did, count as not having seen it), or the code plan question with its plans changed. `next` reads it (`shownHere`): words in a chat not shown the open code plan question or gate as it stands are not read as its answer until it is shown there |
| `QUESTION_ANSWERED` | `tools/aidlc-log.ts` | Fires after a non-gate question response; approval choices are lifecycle events owned by `report` |
| `QUESTION_REPLIED` | `hooks/aidlc-record-human-turn.ts` | A harness question box (Claude Code's `AskUserQuestion`, Codex's `request_user_input`) came back with the person's answer: one row per question, with the question as shown and the reply as given. It decides nothing and spends no turn, so the answer is on record even when no `QUESTION_ANSWERED` is logged for it. Only this hook writes it: the public `append` CLI refuses it, and a worktree's audit merge never copies it |
| `QUESTION_UNANSWERED` | `hooks/aidlc-record-human-turn.ts` (Codex adapter) | A harness question box came back with no answer (Codex's box runs out after about two minutes). Records no human turn and spends any earlier one, so no answer or approval is recorded until the person replies again; the agent asks the question again. Only this hook writes it: the public `append` CLI refuses it, and a worktree's audit merge never copies it |
| `REQUEST_ROUTED` | `tools/aidlc-orchestrate.ts` | The person sent the words a routing question asked about to separate new work or to reshaping the plan (`Request` names the question). The words answer no question the work in progress has open: a checkpoint, the verification command and the code plan question keep none of them, a gate keeps none as its words, and a decision on those questions needs a reply after this row. A request made through them (creating the new work) still stands. Written once per request. |
| `SUMMARY_CONFIRMATION_RECORDED` | `tools/aidlc-log.ts` | Human-backed consolidated-summary receipt; new rows carry `Hash Scope: confirmed-content-v2` (scope and legacy migration below). A `Looks correct` receipt also carries `Summary Authorization Id`, the authorization the confirmation minted (a digest of the attempt, stage, Unit, workflow, questions path, confirmed content, and choice); the same id becomes the scope's active authorization under `<record>/.aidlc-engine/summary-authorization/`, and a `Request changes` reply withdraws it. A `Request changes` receipt whose reply said what to change also carries `Feedback`, the person's words. Reserved from public audit append. |
| `VERIFICATION_COMMAND_RECORDED` | `tools/aidlc-log.ts` | Human-approved project check command for the current intent workflow. Binds `Checkpoint: Construction Verification Command`, the canonical single-line command's `Command SHA-256`, the full canonical `Command Label` (at most 1024 control-free characters), and exact `User Input: Approve` to the matching pending decision's one-shot challenge and offered choice: the person's own reply to it, in the chat that asked or in a new one while it is the newest question asked (`Session` names the chat that answered). When that reply says yes and names another command, and contains it letter for letter as whole words (`npm run test` inside `npm run test:ci` does not count), the receipt carries the command they named, so its `Command SHA-256` and `Command Label` differ from the question's. Unrelated human turns cannot authorize it. The typed state setter and Unit verification require the latest receipt; changing the command requires a new receipt and re-verification. In an attended run they also require that the copy of the project they run in lists the command's `Command SHA-256` in its own list of approved check commands (`aidlc/.aidlc-engine/approved-check-commands`, never committed), which the person's Approve in that copy adds; in another copy the person is asked once first. A copy from an earlier release, with no list yet, counts the commands the Unit checks of its active piece of work already ran, and its first Approve starts the list with them. An unattended run (`AIDLC_UNATTENDED=1`) uses the latest receipt as it is. Reserved from public audit append and worktree audit merge. |
| `CONSTRUCTION_POLICY_RECORDED` | `tools/aidlc-log.ts` | The person's choice at a Construction policy question, from workflows that asked one: bound to the person's reply to it (`Session` names the chat that answered), `Field` (Construction Checkpoints, Execution, or Iteration), `Value`, and exact `User Input: Approve`. The conductor no longer asks this question (the typed setter acts when the person asks, see `CONSTRUCTION_POLICY_SET`); a current receipt still authorizes its one value, and applying it spends the receipt. Reserved from public audit append and worktree audit merge. |
| `CHECKPOINT_VERIFICATION_RECORDED` | `tools/aidlc-construction-checkpoints.ts` | Emitted by `verifyConstructionCheckpoint` under the audit lock after the command's final proof is written. Carries `Unit`, `Kind`, last `Stage`, `Stages`, `Verification Id`, `Fingerprint`, `Command SHA-256`, `Exit Code`, `Verified`, `Run floor`, and claim-attempt fields. When the Unit's blocking gate checks ran at the checkpoint (solo Unit-major work) and the evidence was unchanged by the command, it also carries `Blocking Checks` (`<stage>:<sensor>@<binding digest>=passed|overridden`, the binding digest over the check's id, timing, severity and match), `Checked Outputs` (a JSON map of each checked file to its line-ending-normalized SHA-256) and, after the person's Override, `Blocking Sensor Override`, `Blocking Sensor IDs`, `Blocking Sensor Detail Paths` and `Blocking Sensor Reasons`; the stage gate after the last Unit leaves out a file a Unit's current checkpoint checked while its hash and the binding are unchanged. Verification requires the latest current-attempt receipt to match the proof id, evidence fingerprint, authorized command digest, and current run floor with `Verified: true`; hand-written proof JSON cannot authorize approval. On a checkout with no proof file at all, the receipt stands in for the proof of a Unit already approved whose evidence is unchanged. Reserved from public audit append and worktree audit merge. |
| `PLAN_APPROVAL_RECORDED` | `tools/aidlc-log.ts` | Human-backed Code Generation plan receipt. The authority it records binds to intent, stage or Unit target, stage attempt (run floor), content fingerprint (the projected plan and instructions plus the Testing Contract hash), prompt (the questions file with answers blanked), and session response, never to the identity of the directive that presented the question nor to row order. The row also carries the directive epoch and the raw questions-file digest (`Questions SHA-256`) as provenance; both are recorded and never compared, so a note appended to the questions file after approval leaves the decision standing while a change to the prompt the human saw retires it. When the person wrote their answer on the questions file's `[Answer]:` line, the row keeps that line as found (`Answer Line In File`, beside `Person Reply`) before the engine writes its own mark there; a Request Changes answer's `QUESTION_ANSWERED` row keeps it the same way. Protected runtime state is the authority; this row is provenance only. |
| `PLAN_APPROVAL_SKIPPED` | `tools/aidlc-plan-approval-ask.ts` | Written by the engine when plan approval is off for this piece of work and it hands over the build of a ready plan without asking: by `next` when the build fits one message, or by the `continue` that delivers the build's last rules part. A rules part alone writes nothing. If that write failed, the next handover of the same build writes it: a fresh `next` gives the build again, after its rules again from part one when they came in parts. Carries the same target, attempt, and fingerprint fields as `PLAN_APPROVAL_RECORDED` plus `Source` (where the off setting came from); the questions file reads `[Answer]: Plan approval off` and the protected receipt is marked skipped, so no reader mistakes it for a person's approval. Team merge accepts it as the Unit's plan record |
| `PLAN_APPROVAL_OVERRIDDEN` | `tools/aidlc-log.ts` | The human-only break-glass exit for Plan Approval. Fires only when the person asked for the plan to be built anyway, in their own words or a pick, in a reply after the refusal that offers it was shown (the engine keeps when it first offered it in the work's record, `.aidlc-engine/plan-approval-override-offered.json`, and the reply must be one no approval or other decision has used since), the conductor ran `answer --checkpoint plan-approval --override-file <file>` with their reason written to that file (the older `--override '<reason>'` spelling is still read), and the normal receipt path refused. Carries `Reason`, `Failed Checks` (what the normal path refused), `Session`, `Unit` or `stage-level`, `Fingerprint`, and `Person Reply` (their latest reply since the offer, when the host passed their words; a Kiro IDE build that passes no typed text leaves it out); the paired `PLAN_APPROVAL_RECORDED` row carries `Override: yes` and the same `Person Reply`. The receipt it accompanies binds to plan content and stage attempt only, so no later check compares its source. One reply records one override, an unattended run (`AIDLC_UNATTENDED=1`) records none, and the conductor never proposes or initiates it |
| `REVIEW_REQUESTED` | `tools/aidlc-log.ts` | Fires when the conductor dispatches the reviewer defined by `stage-protocol-reviewer.md` §12a. The first request of an attempt (not `--person-asked`, `--retry-pending` or `--single`) runs the stage's advisory gate checks on the scope's outputs once they are all written (`completionChecksStep` in `aidlc-state.ts`, through `aidlc-state.ts completion-checks`); when one reports findings, no `REVIEW_REQUESTED` row is written and the command returns a `print`, the agent's step, naming them and the same request. The stage's required `review_artifact` scalar names the Markdown output the review is about; plugin-added outputs and produces ordering cannot change it. A new `--unit` request must name a member of the authoritative DAG or a Unit proven by a matching open or merge-confirmed tool-owned Bolt attempt in the current no-DAG attempt; a completion still awaiting its `AUDIT_MERGED` merge evidence, like a historyless Unit, refuses. A single stable file-identity snapshot captures the declared artifacts and binds the reviewed output bytes (`Artifact Fingerprint`) and the request-time workspace source for `workspace_requires` stages; summary-owned questions use the `summary-input:sha256:<digest>` projection described above, masking only the canonical confirmation answer unless explicitly named by `review_artifact`; the row mints a `Request Id` that the completion row and the review record echo. The command's JSON returns `requestId` and `reviewFile`, the slot under `<record>/.aidlc-engine/reviews/` where the reviewer writes its review, one per request id (a retry reuses it; a replacement gets its own, so a late review of the request it replaced never fills it); the request opens that slot, removing a draft an earlier incomplete dispatch of the same request left. It also returns `recordVerdict`, the same command with `--verdict <READY|NOT-READY>` added, which is what records the terminal receipt. `--retry-pending` re-issues one unmatched request with the original binding and request id when the artifacts and source still match; a request recorded before request ids or source binding gains them through that one retry, marked `Upgrade: legacy-request`. A pending request whose outputs or source changed before its verdict (every output and any unit source manifest still readable) cannot be retried, and under strict its verdict is refused unless what moved is only what the `REVIEW_COMPLETED` row below leaves out; it is replaced by a new request at the same pass number, which carries `Replaces Request Id` (the replaced request's id, or `none` for one recorded before request ids) and, when the replaced request was the stale-receipt recovery, the same `Recovery` and `Recovery Cause`. The replacement takes the replaced request's pass, so it does not count against the review budget, and it starts with its own retry; it is a replacement only when it names the pending request at its scope and pass, otherwise it counts as an ordinary request; a replacement interrupted in turn is replaced the same way. Readers project a replaceable request as `outstanding` at its pass: wave entries carry `review_state: "outstanding"`, gate refusals name that pass, the guard recovery offers `request-review`, and a retry or a request for another pass is refused with the exact command. The JSON returns `replaces`. `--person-asked` says the conductor read the person's words as asking for this review, and `--message` names the message they asked in; with that message sent since the review was last requested, and one the message proof's request form proves (`proveMessage` in `aidlc-message-store.ts`), a pass past the stage's passes or its spent recovery, or one that would otherwise wait for its Unit's approved build, is recorded, marked `Person Asked: true` with their kept words as `Person Reply`. A Code Generation request recorded while an ordered build of its Unit has not started carries `Before Build: true`, whoever asked, where this checkout holds the approval's own receipt; once that build has started, `next` reads it on the request the kept verdict names (`Request Id`) and names one review of the work as it is now. A missing or unreadable output is not a replacement case: restoring it can make the original request current again. Rows written under the retired appendix protocol also carry `Review Appendix Artifact`, `Review Appendix Offset`, `Review Appendix Prior Digest`, `Review Appendix Prior Length`, and `Review Challenge`; they stay readable and a completion of such a request echoes them unchanged. On Kiro (kiro-ide), while the reviewer read-scope check holds for the work, a `--unit` request also writes the reviewer copy `.kiro/agents/aidlc-scoped-review-<first 12 hex of the request id>.md` (the installed reviewer denied reads in every other Unit's folder) and returns its name as `dispatchAgent`, the agent the conductor dispatches; the verdict deletes it, and a copy whose review is over without a verdict goes at the next request, verdict or session start ([reviewer-scope hook, Kiro](06-hooks-and-tools.md#pretooluse-aidlc-reviewer-scopets)). |
| `REVIEW_COMPLETED` | `tools/aidlc-log.ts` | Fires only after a matching positive-iteration request and a fresh check of current summary confirmation and output admission. One coherent artifact snapshot must reproduce the request's review fingerprint, including exact reviewed output bytes and the summary-input projection above: the reviewer writes no artifact, so `Request Fingerprint` and `Artifact Fingerprint` are the same identity. The review is read from the request's review file (the file its `Review File` field names, or for a request recorded without that field, before per-request review files, the pass's shared `<iteration>.review.md` only; a `--review-file` must name that same file), validated with Bun's Markdown parser (one rendered Verdict matching `--verdict`, one Reviewer, one Iteration, no later Markdown or raw-HTML H1/H2, where a review file's plain top-level `#` or `##` lines are recorded as `###` (only those markers change, and `Review Headings Made Level 3` names each line) and checked again; literal examples in fenced/inline code and HTML comments carry no authority, while list/blockquote/table containers cannot mint ownership), and written as a version 1 review record at `<record>/.aidlc-engine/reviews/<stage>/stage/<attempt>/<iteration>.json` or the Unit path. The row names it and pins its digest. The record's compatibility `findings` array retains only `New`, `Unresolved`, and `Resolved`; an optional derived findings snapshot stores the full engine-owned list. An older release reading that array shows a decided finding later reported fixed with its earlier decision, and a reopened finding as resolved, until the next review. An isolated `--single` record keeps the review's own findings as written, with no derived snapshot. The engine reads the new Prior findings and New findings report, assigns new IDs, and protects decided rows. The old six-column table and legacy embedded `## Review` remain readable during transition. A malformed report is refused once, naming the rule, row or cell at fault beside the rewrite guidance. After `--retry-pending`, unknown prior IDs become new findings, duplicate prior rows after the first become notes, new-table IDs are ignored, and a wholly unreadable report adds `R-00` while retaining the prior list. Request-time and completion source fingerprints use the same Git-independent bounded filesystem identity; under strict they must match, except that a path Git ignores, HEAD does not track and `.aidlc-source-paths.json` does not register is left out, as at completion, when the request's listing is on this machine and Git can answer, and that listing becomes the row's `Source Listing`. A retried incomplete review (no review file, or one that is not a whole review for either verdict) may record `NOT-READY` with an empty review record that keeps none of the file's text; over a file it records once the reviewer has finished, so while the reviewer has no `SUBAGENT_COMPLETED` row since the retry and an agent sent in the background since the retry is still in the in-flight ledger, the verdict waits for it to return, until the person writes (once they have written since the retry, their words come first and the fallback records). That row carries `Review Finished: no`, and readers take an older row with an empty record the same way: no reviewer gave the verdict, so a Unit checkpoint asks about it as a review that did not finish and an approval over it records `Review: not finished`. The field feeds no fingerprint, epoch or receipt identity. The reviewer's own `**Verdict Dictated:** yes\|no` line (read with the same renderer as the other authority lines; one value, or nothing) is recorded as written as `Review Verdict Dictated`; on `yes` the command's `change_notices` carry one line in the person's words, that the reviewer was told what to conclude before it looked, and the stage gate, the team Unit gate and the Construction Unit checkpoint say it once more under strict. `no` is recorded as written and nothing is said; a missing line, or one the renderer cannot read as a single `yes` or `no`, writes no field and refuses nothing. On a host whose harness declares `agentFinishRecorded` (Claude Code, in its own shell), a verdict recorded with no `SUBAGENT_COMPLETED` row of the request's reviewer since the request (a row naming that reviewer and carrying the `Review File Digest` for the request's review file; another agent's row is not it) is marked `Reviewer Finished Before Verdict: no` and said the same way (one line with the verdict, once more at those gates under strict): no reviewer had finished. On every other host the same mark needs the dispatch record (`SUBAGENT_DISPATCHED`) to show it: a helper sent since the request, every helper sent since then closed by its own `SUBAGENT_COMPLETED` (the same agent, compared without case, one completion per dispatch), and none of them the reviewer; nothing sent since the request, a helper still out (a failed or cancelled task, a row still to land), the reviewer sent at all, or a helper sent with no name or several writes nothing. Every doubt writes nothing: another host whose dispatch record does not show it, a delegated worktree, a chat whose hooks do not write into the record, a background agent sent or finished since the request (the in-flight ledger, which names no agent), a completion row since the request that names no agent (`unknown`), a `log-subagent` heartbeat since the request newer than every completion row since it (a hook run that left no row), a `log-subagent.drops` line since the request, or a reviewer row in another shard in the same second. The verdict records either way. A verdict recorded for an earlier pass than one the stage or Unit already has a verdict for, in the same attempt, answers its own request and changes no verdict: the later pass's verdict stands, so recording a skipped verdict late repairs the trail. |
| `PIPELINE_LINK_COMPLETED` | `tools/aidlc-log.ts` | Fires after one declared pipeline link returns. Carries `Stage`, `Link`, and `Position k/N`; multi-repo chains also carry `Repo`, and isolated runs carry `Workflow=single-stage:<slug>`. On a project with no registered repo, `--repo` naming the project root's store (the name `codekb-path` prints) records the root, with no `Repo` field, and the developer handoff may be `developer-scan.md` or `developer-scan-<that name>.md`. The tool refuses undeclared or out-of-order links within that receipt scope, and answers a link that scope already holds without a second receipt. Main-workflow gate-start, approval, advance, finalize, and workflow completion ignore isolated rows and require every scanned-repo current-attempt link receipt. |

**Summary-confirmation hash scopes.** `confirmed-content-v2` keeps the raw-content
SHA-256 algorithm: normalize CRLF/lone CR to LF, preserve the preamble and
retained sections in file order, and trim trailing whitespace once from the
result. Comments, code, HTML, and a leading BOM in retained content stay bound.
Heading/answer recognition now uses the built-in `Bun.markdown` parser through
`markdownBlocks` / `visibleMarkdownLines`: raw HTML block content never supplies
a heading, answer, or tag. All visible Q<n> and feedback sections remain bound,
including follow-up questions after an assumption decision. Exactly one
post-summary `Assumption Confirmation` section and its contents are excluded,
up to any line spelled as a top-level `## Q<n>` or feedback heading (even
inside raw HTML or code); a same-named pre-summary section remains hashed. A
`Q<n>` or `Assumption Confirmation` heading counts with or without a leading
emoji decoration, by the claim-sources sensor's rule. Any other recognized heading
after the summary fails closed; stage-specific pre-summary headings remain valid.

`confirmed-content-v1` is the supported legacy scope with the same digest
algorithm and the former hand-written visibility rules. A v1 receipt is accepted
when its recorded digest equals the current v2 digest; unaffected documents are
byte-identical and do not require reconfirmation. A v1 mismatch refuses with
`SUMMARY_CONTENT_SEMANTICS_CHANGED`: the receipt predates the Markdown-parser
upgrade, so either the confirmed content changed after confirmation or raw HTML
content that v1 treated as confirmed text is no longer part of it. Raw HTML
headings and control tags are now excluded from Markdown recognition. Re-present
the summary and reconfirm to record v2; the refusal does not assert an edit.
A v2 mismatch retains `SUMMARY_CONTENT_STALE` and the existing “changed after
confirmation” refusal. Unscoped receipts retain whole-file SHA-256 and existing
recovery, including reconfirmation after an allowed append. Unknown scopes still
refuse with `SUMMARY_HASH_SCOPE_INVALID`. Earlier identical confirmations also
resolve v1 through the v2 hash function; no stored receipt is rewritten.

### Unit lifecycle (inline per-unit Construction stages)

| Event | Emitter | Notes |
|---|---|---|
| `UNIT_STARTED` | `tools/aidlc-state.ts` | `unit start` — requires the exact stage/Unit pair currently routed by the engine, a safe Unit identifier from the authoritative DAG (including safe legacy spellings), and no other open Unit, except one set aside for this Unit |
| `UNIT_PAUSED` | `tools/aidlc-state.ts` | `unit pause` — requires `--reason` and `--next-action`; the engine routes the paused unit first and hard-stops until an explicit resume. `--set-aside-for <unit>` records `Set Aside For`: the person asked for that Unit's work meanwhile (a unit-major reopen), so the walk takes that Unit first and then asks to resume this one. With `--set-aside-for`, a unit already paused keeps its own reason and next action when they are not given |
| `UNIT_RESUMED` | `tools/aidlc-state.ts` | `unit resume` — only a paused unit can resume, and only while no other unit of the stage is in progress |
| `UNIT_COMPLETED` | `tools/aidlc-state.ts` | Serial `unit complete` verifies the active unit's required artifacts and refuses while the Unit's review request is open with no verdict, naming the verdict (or retry) command; the person's words since the last question, or their pick of the receipt on a recovery ask, let it record (their approval then goes over the review). A verdict the record could not verify, a stale receipt and every other freshness question stay the gate's. Under autonomous Construction a completion (serial or `--wave`) whose last verdict is NOT-READY with a point above Minor open goes on and keeps one line for the person's reply (`keepLeftOpenLine` in `aidlc-review-brief.ts`, #4072); the row records nothing of it, and `/aidlc --status` works the open points out from the reviews. Wave `unit complete --wave` instead verifies the engine still exposes that entry as build-complete/review-settled, binds the receipt to the final artifact fingerprint, then commits without opening a single-active checkpoint. All lifecycle rows carry an exact boundary-event/timestamp/ordinal `Run floor` (or a fail-closed cross-shard ambiguity token); receipt mode stays enabled across attempts, so stale, changed, ambiguous, reopened, or not-yet-fanned-in Units block the gate until they complete again. With Construction Checkpoints on, a wave receipt whose outputs changed after it stays a receipt while every output is there: the Unit's checkpoint re-checks the change (`strict`) or accepts it with one line (`relaxed`, `off`). Under Guard Policy `relaxed` or `off` it stays a receipt without checkpoints too, and the stage's gate says the change once. |
| `UNIT_SKIPPED` | `tools/aidlc-state.ts`, `tools/aidlc-unit.ts` | `skip --unit`, reached only through `aidlc-orchestrate.ts report --result skipped --unit` for the unit-major walk's live (stage, unit) beat, a team-owned Unit's included (and, for the person's own skip of the walk's first stage with no `--unit`, once for the beat's unit and once for each unit that still owes the stage), or by `aidlc-unit.ts claim`, which records for its attempt each step main skipped for that Unit before the claim, or through `aidlc-jump.ts execute --units <unit> --stages <steps>` when a forward jump moves that unit on (the jump tool runs the state tool with a token bound to its own PID; every other direct `skip` is refused). The unit owes that stage nothing in its current attempt (same `Run floor` as `UNIT_COMPLETED`), so the walk moves on while other units still owe the stage; the stage itself becomes `[S]` only once no unit owes it. A unit's step reopened behind its stage approval (a `[x]` stage before Current Stage) is skipped for that unit only, with its checkbox and Current Stage left as they are. |
| `UNIT_MERGED` | `tools/aidlc-state.ts`, `tools/aidlc-unit.ts` | Main landed the pinned candidate content, received the team's audit shard, and folded this Unit's derived row. Fields bind the row to Unit, owner, pinned candidate OID, merge commit OID, and attempt generation. A Unit built as work of its own is recorded by the home's merge check instead (`aidlc-unit.ts` `checkTeamResults`) once every repo it changed merged, with `Built By` and `Merged In` (each repo's commit and how it merged) in place of the pinned and merge commit OIDs. |
| `UNIT_SENT_BACK` | `tools/aidlc-unit.ts` | `send-back <unit>` at the lead's project: a Unit goes back to whoever built it from Build and Test in the failure's words; the merges before it no longer count (`unitMergesStanding`); fields `Unit`, `Owner`, `Attempt Generation`, `Failure` (the text its builder hears) and the lead's own `Person Reply` and `Message Id` |
| `UNIT_MERGE_TAKEN_BACK` | `tools/aidlc-unit.ts` | `merged <unit> --repo <repo> --pull-request <n>` with the right number, or `release <unit>`, at the lead's project: a merge counted by the lead's word or by a pull request they named no longer stands (`unitMergesStanding`); the naming, the word and done come off the plan in one commit; fields `Unit`, `Attempt Generation` and the lead's own `Person Reply` and `Message Id` |

Team-owned unit-major runs add a derived `## Unit Progress` table to state. The
engine rewrites it from these receipts, artifacts, reviews, Unit gate rows, and
`UNIT_MERGED` receipts on each `next`; it is not an authority and manual cells
are ignored. Once a pinned merge transaction or `UNIT_MERGED` receipt exists, a
`merged` column prevents the per-unit block from settling until every merge-bound
row has landed. Claims alone retain the increment-2 projection without this
column.

### Scope and configuration

| Event | Emitter | Notes |
|---|---|---|
| `SCOPE_DETECTED` | `tools/aidlc-utility.ts` | `detect-scope` subcommand; `Source` field records provenance (freeform / keyword / env / cli) |
| `SCOPE_CHANGED` | `tools/aidlc-utility.ts` | `scope-change` subcommand on active workflow |
| `PLUGIN_SELECTION_CHANGED` | `tools/aidlc-utility.ts` | `select-plugins` set-mode; fields: `Previous Selection`, `New Selection` |
| `DEPTH_CHANGED` | `tools/aidlc-guard-switch.ts` | `config set depth <value>` / `config-change --depth` |
| `TEST_STRATEGY_CHANGED` | `tools/aidlc-guard-switch.ts` | `config set test-strategy <value>` / `config-change --test-strategy` |
| `UNIT_OWNERSHIP_SET` | `tools/aidlc-state.ts` | `set-unit-ownership team|solo`, with `Home Location` as teams are chosen for team work on a remote (work that records code repos of its own records `local` with no remote) (`aidlc-unit.ts` runs it when a teammate took a Unit of solo work from another machine); team switches a stage-major plan to unit-major first (`CONSTRUCTION_POLICY_SET`) |
| `UNIT_GATE_RHYTHM_SET` | `tools/aidlc-state.ts` | `set-unit-gate-rhythm per-stage|unit-end [--message <id>]`; team mode only; `unit-end` over `per-stage` on the lead's proved message (its `Person Reply` and `Message Id` on the row) or their own terminal, never unattended (`settingAskedIn`); also `set-unit-ownership team --teammate-took` when the solo work was approved once per Unit |
| `LEAD_SIGN_OFF_SET` | `tools/aidlc-unit.ts` | `lead-sign-off on|off [--message <id>]` at the home; `off` over `on` on the lead's proved message or their own command typed whole or at their own terminal, never unattended (`settingAskedIn`); fields `Mode` and, from the message `--message` names when it proves, the lead's own `Person Words`, whole, `Person Reply` and `Message Id` |
| `LEAD_HERE_SET` | `tools/aidlc-unit.ts` | `lead-here [--off] [--message <id>] (--request-file <file> \| --person-words <text>)` in a checkout that did not make the plan; the lead's own `Person Words`, whole, and `Message Id`; with `--off`, `Lead Here: off` (a row without it reads as on); `planMadeElsewhere` reads this checkout's own newest such row in its own shard, else, in a person's own worktree, its main checkout's, which decides whatever else the record holds |
| `UNITS_ASSIGNED` | `tools/aidlc-unit.ts` | `assign --here <unit>` at the home: `Here` names the Units the lead builds at the home (their claims taken for the lead's own work), with the lead's words as `Person Words` |
| `UNIT_TAKEN_IN` | `tools/aidlc-unit.ts` | `take <unit> --plan <work id> --from <address>` (or `--home <record>` for solo work): a build of one Unit of a home's work, started in the space of whoever took it; fields `Unit`, `Team`, `Home Location` (the plan's repository), `Home Work`, `Home Attempt`, `Home Commit`, `Copy Fingerprint`, `Home Approvals` (the home's approvals as data, never this build's), and for an early take only `Early On` (each Unit it started on, with each repository, branch and head it started from there, or the Unit's name alone where it changed none of them: the build reads its early starts here, and a take written to its record later carries them) |
| `UNIT_PUSHED` | `tools/aidlc-unit.ts` | `push` in a Unit's build: its branch pushed in each repo it changed and the result sent home; fields `Unit`, `Branch`, `Repos` (each repo with its pushed head) |
| `CONSTRUCTION_POLICY_SET` | `tools/aidlc-state.ts` | `set-construction-iteration`, `set-construction-checkpoints`, or `set-construction-execution` applied a changed value; fields `Field`, `Value`, `Previous Value`, and the `Construction Iteration` / `Construction Checkpoints` left in force, plus `Person Reply` (the words of the person's turn that asked for it, or the option they picked in a question box) when the change was theirs during Construction. During Construction the setter applies a change only when a person turn since the last decision is on record (or a current `CONSTRUCTION_POLICY_RECORDED` receipt), never on an unattended run. Unit receipt floors read it, so a stage start recorded under stage-major flooring stays a boundary after a switch to unit-major iteration or checkpoints, and one recorded under unit-major flooring stays out of a Unit receipt's floor after a switch back to stage-major with checkpoints off; each Unit's receipt floor keeps that Unit's own reopen (a Unit-tagged `GATE_REJECTED`) in every mode, and a stage's first start recorded after its Units finished in a unit-major walk (the late gate cascade) is not a restart |
| `REVIEW_CLASS_CHANGED` | `tools/aidlc-guard-switch.ts`, `tools/aidlc-utility.ts` | `config set review <value>` / `config-change --review` / a combined `scope-change --review` set or cleared the per-run review override |
| `RECOMPOSED` | `tools/aidlc-utility.ts` | `recompose` subcommand - the adaptive composer's in-flight plan re-shape (pending-stage suffix flips under the audit lock); `scope-change --skip` on finished work, for the stages it takes off the plan before its reopen |
| `SCOPE_SAVED` | `tools/aidlc-utility.ts` | `scope-save` subcommand - the person kept a piece of work's current plan as a reusable scope |
| `GUARD_POLICY_SET` | `tools/aidlc-guard-switch.ts`, `tools/aidlc-lib.ts` | The utility applier builds a row for `config-change --guard-policy <strict\|relaxed\|off>` or a changed scope-owned default in `scope-change`; lib's `appendGuardPolicySetRow` (through `governedGuardPolicy`) records an effective memory-layer change observed at a governed checkpoint. Fields: `Old Value`, `New Value`, `Source` (`you`, `scope <name>`, `<layer>.md`). Utility rows use the previously persisted intent value for `Old Value` (raw text if invalid; `strict` if absent), not the memory-effective value; checkpoint rows retain effective old/new values. |
| `CHANGE_CONTROL_SET` | `Reserved (retired name)` | The name `GUARD_POLICY_SET` replaced. Written by releases before the rename and still read as the same setting history; no shipped emitter writes it. Same fields: `Old Value`, `New Value`, `Source` |
| `CHANGE_ACCEPTED` | `tools/aidlc-lib.ts` | A governed checkpoint (plan-approval source drift, review-receipt content change, summary-confirmation authorization, construction-unit change to an approved Unit's work with reviews off, units-generation: the work's repos changed after Units Generation was approved) accepted an input change under `relaxed` or `off` (for workspace source that moved after a plan was approved, and for a stage-entry source record, or the list of files the last swarm landing kept, missing on this machine, under every policy; for `units-generation` under `strict` too, once the person replied to the next step's question or the run is unattended; for a Unit's written review missing on this machine at the close of a Code Generation built side by side with every batch approved, under `strict` too) and continued. Or the person said that a folder is not their code while a plan that may be built, or a Unit no review checks again, was approved (`aidlc engine source leave-out`, under every policy): the row carries their `Message Id` and the folder as `Changed`. Fields: `Stage`, optional `Unit`, `Checkpoint`, `Changed`, `Recorded`, `Current`, `Details` (the one line the human hears). One row per distinct change; the same values never produce a second row; the passes of one build of a Unit whose written reviews are not on this machine make one row together, naming the latest such pass |
| `GUARD_RESTORED` | `tools/aidlc-guard-switch.ts` | `config-change --guard.<fence> on` switched a fence back on for this piece of work after a per-work `off` or forced it on above a policy word that lowers it. Fields: `Guard` (the switchable fence), `Scope`, `Source` (`you`). The matching `off` writes `GUARD_DISABLED` |
| `CEREMONY_SET` | `tools/aidlc-guard-switch.ts` | The shared `config-change` / `scope-change` applier builds changed-setting rows, appended in the same audit batch as the other settings and any scope event. Fields: `Key` (`sensors`, `learnings`, `summary_confirmation`, `plan_approval`, `collaborators`), `Old`, `New`, `Source` (`you` for an explicit set, `scope <name>` for an inherited default); `Old` is the previously saved value (raw text if invalid; scope default if absent), not the environment-effective value. `--intent` / `--space` pin the state and audit shard together. Public `append` / `append-batch` cannot forge the setting row. |

All nine intent settings share `config-change`: `depth`, `test-strategy`,
`review`, `guard-policy`, `sensors`, `learnings`, `summary-confirmation`,
`plan-approval`, `collaborators`, in that order. Three per-fence keys, `guard.review-freeze`,
`guard.state-transition`, and `guard.reviewer-scope`, use the same setter and
take `on` or `off`; `guard.plan-approval` is an alias of `plan-approval` (one
switch, no `Guards Off` entry). The matching slash flags and every
`config set <key> <value>` route can combine settings in one transaction.
`config get` and `config list` expose all thirteen keys; Guard Policy, fence, and
ceremony values include effective sources, and the retired key `change-control`
resolves to `guard-policy`. `config-change` accepts only those setting flags plus
`--intent`, `--space`, and `--project-dir`, requires at least one setting, and
refuses unknown flags by name. Validation precedes the complete mutation, so
invalid values cannot partially apply companion settings.
When a typed prompt includes a lowering switch, the human-turn hook uses the
same settings applier for every companion intent setting under one lock.
Human presence has no per-work switch: only `AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1`
lowers it, set machine-wide or recorded with `aidlc config flags --bypass`. A `guard.human-presence` setting
refuses the entire update rather than changing it or any companion setting.

Guard Policy (`strict`, `relaxed`, `off`) decides two things. First, the
consequence of an input change after a human approval or confirmation: `strict`
reopens the approval with the existing remedy, while `relaxed` and `off` record
the change and continue. Workspace source that moved after a plan was approved is
recorded and continued under every policy; under `strict` only an edited plan or
test instructions reopen Plan Approval. Second, which authority fences stand aside for this
piece of work: `strict` lowers none, `relaxed` lowers `plan-approval` and
`review-freeze`, and `off` lowers those two plus `state-transition` and
`reviewer-scope`. Claimed-checkout Unit write ownership remains mandatory. No
value removes initial Plan Approval or other gates, alters a reviewer's verdict,
deletes evidence, lets an agent answer for a human, or lowers `human-presence`. A
governed checkpoint reads the setting only when it meets such a change.
After Plan Approval, plan, test instruction, and Testing Contract edits for the
same target and attempt continue without reapproval when the effective
`plan-approval` fence is lowered by `relaxed`, `off`, or an explicit per-work
off setting. An effective fence-on setting reopens approval. Continuation
preserves the original human approval evidence and does not certify the edits
as approved.
Configuration reads and writes, `intent-create`, and status also resolve the
relevant policy. An invalid memory `Mode:` is a validation error naming the file
and the three allowed values when read; a governed check that meets no input
change reads nothing.

An explicit `--guard-policy relaxed`, `--guard-policy off`, or
`--guard.<fence> off` under a memory layer's `Mode: strict` refuses the entire
command, including other setting flags and any scope change, and names the
memory file. Explicit strict, turning a fence `on`, and unrelated settings
remain allowed. Memory-held strict also forces any previously lowered fence
back on while that line stands, unless a machine-wide kill switch takes
precedence. The persisted `Guards Off` entry remains and takes effect again
only after the memory line no longer holds strict. Scope-owned Guard Policy
follows a stricter new scope default. A lower default follows when the command
names the message the person asked for the scope change in (`--message <id>`);
otherwise the stored value stays and the output says so in one line. Ceremony values still
follow the new scope under memory policy, which controls the effective Guard
Policy. Changed stored values or sources are audited with scope provenance;
explicit overrides and absent legacy rows are preserved. Explicit Guard
Policy and ceremony flags store `<value> (set by you)` when the record shows
the person asked (`settingTheirs`: their typed line, their own terminal, or
the message the agent names with `--message <id>`, which the setter proves came
from them through this chat and was not used up by a later decision) and
`<value> (set by a command)` otherwise. When the agent sends such
a setting through `next` and the person's line did not carry it, the `config
set` step `next` names ends with `--message '<id>'`, for the agent to fill with
the id of the person's message that asked for it (the step names the ids and
times of the messages it can name).
A same-value source change still counts as a change; `review adversarial`
clears `Review Override` to an empty string.

A typed fence or Guard Policy switch is applied by the setter the agent runs
from its first `next` (`config set`), under the person-turn rule; the human-turn
hook records the message and applies nothing.
The accepted lowering forms include `/aidlc --guard-policy relaxed|off` and
`/aidlc config set guard.<fence> off`.
Codex uses `$aidlc` instead of `/aidlc`, including in refusals.
Both config and flags-first forms accept companion intent settings plus
`--intent <name>` and `--space <name>`; omitted selectors use the hook payload
session's workflow selection. Each selector is permitted at most once.
A nonexistent named intent is refused. Without a state file, two switches are
kept for the piece of work this chat starts next: Guard Policy `relaxed` or
`off` (alone, or as a flag of the new work's description), which a later
`strict` withdraws, and plan approval `off` (`guard.plan-approval off` too),
which a later `plan-approval on` withdraws. Any other fence switch says to
create the piece of work and type it again.
The hook records the line whole and applies nothing. The engine's `next` hands
the line to the setter once (`next` keeps the mark whether the agent passed the
line or a bare `next` took it, so a setter that changes nothing is never named
for the same line again), and the setter checks memory-held strict, then uses
the shared settings transaction with `typedByPerson: true` to append audit rows
and write state under the audit lock. Its lines are the step's own output, so
the person hears them in every harness. A lowering memory-held strict refuses is
not handed to the setter: `next` says the team's line itself.
Apart from those two grants for the next piece of work, no switch is saved for
later, and the CLI performs no switch-authority session lookup; hooks run on Windows too, so every harness that forwards the prompt
supports this path.

After the memory-strict check, `config-change` and `scope-change` carry out an
explicit lowering when the command names the message the person asked in
(`--message <id>`, proved by `proveMessage`), when they typed it on their own
line, or when they ran it at their own terminal: the conductor runs them when the
person asks in their own words or picks a `lower-fence` remedy. Without one they
refuse, leading with the `--message` retry, unless the change is a no-op or
`fenceKeyBypassed` allows the fixture or harness-launch presence bypass.
A fence already off for this work and a policy word already equal to the
current line with source `you` need no key.
Direct `intent create --guard-policy relaxed|off` from chat is refused when the
value is below the scope default: create
the piece of work, and the agent runs the setter when the person asks for the
lower value; a scope's own default applies at creation without asking, and on a
scope change a lower default applies when the person asked for that change. Typed by the person before the work exists, or in the same message as new work, Guard Policy `relaxed` or `off` is kept for the piece of work this chat starts next and answers that request: `intent create --request <id>` for it records `Guard Policy: <value> (set by you)`, with or without the flag, and any open work keeps its own policy.
`AIDLC_UNATTENDED=1` suppresses prompt-time application and refuses CLI lowering
before the presence bypass can apply.
The session-start hook keeps its `presence-bypass-<session>` stamp in the Plan
Approval runtime directory for an attended harness launched with
`AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1`; an inline environment assignment does not
establish the bypass.
A `lower-fence` remedy is a `command` remedy whose `command` is the setter:
when the person picks it, the conductor runs it and says in one line what
changed.
Model tools cannot invoke hooks or write `aidlc/.aidlc-engine/sessions/` or any
`.aidlc-plan-approval/` or `<record>/.aidlc-engine/gate-words/` directory, as enforced by the
[state-transition guard](06-hooks-and-tools.md#pretooluse-aidlc-state-transition-guardts).

The retired spellings resolve for one release and are never written: the scope
key `change_control`, the state field `Change Control` (`setGuardPolicyLine`
removes the retired line on every policy write, retaining only `Guard Policy`), the
memory heading `## Change Control`, the flag `--change-control`, and the config
key `change-control`. A caller that passes the retired flag or config key (or
`validate-grid --change-control`) gets one deprecation line on stderr per process
(`GUARD_POLICY_RENAME_NOTICE`, emitted by `noteGuardPolicyRename`) naming its
removal in the next
minor version. Naming both spellings with DIFFERENT values is refused, whether as
`--guard-policy` and `--change-control` in one command or as `guard_policy` and
`change_control` in one scope file; the same value under both names is accepted.

If a state file carries both `Guard Policy` and `Change Control` with different
policy words, `resolveGuardPolicy` returns `value: "strict"` and
`source: "conflicting state lines"`, with
`conflict: { guardPolicy: <raw>, changeControl: <raw> }` holding both raw values.
Status renders `strict (from conflicting state lines)`; memory-held strict still
wins as before. If both words agree, the `Guard Policy` line is used and the next
policy write removes the retired line. `next` settles a conflict before it reads
the state (`settleGuardPolicyConflict` in aidlc-guard-switch.ts, skipped on a
read-only probe and under memory-held strict): it keeps the line whose value and
source match the newest `GUARD_POLICY_SET` or `CHANGE_CONTROL_SET` row, else the
one line labelled `set by you`, else the one equal to the scope's shipped default,
else the stricter; writes it with `setGuardPolicyLine`; appends one
`GUARD_POLICY_SET` row (`Old Value: strict`, `Source: command`, `Settled`: both raw
lines, `Kept By`: `set last`, `set by you`, `scope default`, `stricter` or
`readable`); and keeps the active directive as a setting write does. The first two
say nothing; the others add one line to the step's `change_notices`, for example:

> This work had two settings for how closely AI-DLC checks changes, and they disagreed. The record does not say which was set last, so AI-DLC keeps the stricter one: it checks everything. You can change it any time.

If the row cannot be recorded, nothing is written and `next` says the conflict as
a statement ("..., so AI-DLC checks everything for now.").

Typing `guard policy relaxed|off` applies the choice through the human-turn
hook immediately; `guard policy strict` runs the strict setter through the
conductor, and either policy write removes the retired line and stops the notice.

Ceremony settings control sensors, learnings, and consolidated-summary confirmation independently. Every shipped scope declares all three explicitly: `classic` sets sensors and learnings to `on` and summary confirmation to `off`, `bugfix` sets sensors to `on` and learnings and summary confirmation to `off`, `express` sets all three to `off`, and the other eight set all three to `on`. A scope file that omits a key still falls back to `on`. An explicit setting writes `<value> (set by you)` to the selected intent when the person typed it and `<value> (set by a command)` when the agent or a script ran it. Turning summary confirmation off on a running piece of work is the person's call, like a fence: their typed switch, or the setter the agent runs when they asked in their own words. `summary_confirmation: off` skips only the consolidated-summary "Looks correct" checkpoint declared by stage frontmatter; intent-capture's separate Assumption Confirmation decision remains. Turned on later (a scope change or the setting), it applies to stage work from then on: a Unit whose work for a per-Unit stage finished before the latest `CEREMONY_SET` that turned it on owes that stage no summary, until the Unit starts the stage again. Turning a ceremony off does not remove lifecycle hooks or the reviews of Units a swarm builds.

Ceremony precedence is environment kill switch (`1`) → valid per-intent field
→ scope default → `on`. A kill switch never rewrites the saved override. An
isolated `--single` attempt uses its selected scope's policy, recorded on its
synthetic stage-start event, rather than the main intent's ceremony overrides.
Its scope is fixed through completion; a different-scope resume is refused.
Legacy isolated starts without a recorded scope retain summary confirmation
and do not enforce that scope comparison.

### Artifacts

| Event | Emitter | Notes |
|---|---|---|
| `ARTIFACT_CREATED` | `hooks/aidlc-write-audit-log.ts` | Write to net-new path, distinguished from UPDATED via `mtimeMs == birthtimeMs` stat check. Carries `Summary Authorization Id` when the written stage and Unit have an active summary confirmation, so completion can ask whether the output descends from the current confirmation |
| `ARTIFACT_UPDATED` | `hooks/aidlc-write-audit-log.ts` | Edit tool or Write overwriting existing file. Same `Summary Authorization Id` stamp as `ARTIFACT_CREATED` |
| `ARTIFACT_REUSED` | `tools/aidlc-state.ts`, `tools/aidlc-log.ts`, `tools/aidlc-jump.ts` | `reuse-artifact` subcommand records keep/modify/redo decisions, and so does `log answer` at the keep, modify or redo question logged with `--question-kind artifact-reuse`, which it also answers (Reverse Engineering keeps `reuse-artifact`); `jump reopen --via redo` records the person's Redo on re-entry as the redo decision for that Unit's step (Unit, Source), so the next run-stage for that Unit and step carries `artifact_reuse` and the conductor does not ask again; the Unit's `unit start` for that step, or a later reopen or jump, spends it. Keep and modify retain the stage scope's engine-owned findings and human decisions. Redo starts a fresh list at `R-01` with no inherited decisions. Optional `Repo` scopes evidence to one registered repo, optional `--single` binds it to the open synthetic attempt, but only `keep` with a complete authoritative artifact set and still-`CURRENT` isolated Reverse Engineering store grants that pipeline exemption. A `keep` on a stage that owes a summary, with a summary confirmation active for its scope (the stage, or the Unit `--unit` names on a per-Unit stage, none without it unless the plan runs that stage once at stage level; in an isolated `--single` run, the questions file its own confirmation names, so on a per-Unit stage that Unit with no `--unit` needed, `{unit-name}` counting as none), also carries that confirmation's `Summary Authorization Id` and `Kept Outputs` (`<sha256> <record-relative path>` for each summary-governed output on disk, line endings read as LF, `keptSummaryOutputs`): each listed output descends from that confirmation while its bytes still match, with no write row, so keeping a document after a new confirmation needs no save a host may not record (Kiro IDE records none for unchanged bytes); this also covers a kept output that has no write row at all. |

### Construction Bolts

| Event | Emitter | Notes |
|---|---|---|
| `BOLT_STARTED` | `tools/aidlc-bolt.ts` | Accepts CSV bolt names for parallel batches; a modern `--worktree` row propagates the immutable Base commit and content-addressed raw-aware Base Source Listing attested at worktree creation |
| `BOLT_COMPLETED` | `tools/aidlc-bolt.ts` | Paired with a prior `BOLT_STARTED` |
| `BOLT_FAILED` | `tools/aidlc-bolt.ts` (`fail` + `abort`), `tools/aidlc-state.ts` (`set-construction-execution serial`) | `--succeeded-siblings` captures parallel-batch survivors; `abort` adds `Reason: aborted` field for sub-classification, and the switch to serial writes the same row for each Bolt a side-by-side build prepared and never landed |
| `AUTONOMY_MODE_SET` | `tools/aidlc-bolt.ts` | Atomically updates `Construction Autonomy Mode` field; validates field exists first (audit-first). While the engine's autonomy offer is open it carries that offer's `Question Id` and `Question Type: autonomy-choice`, which closes it |

### Session

| Event | Emitter | Notes |
|---|---|---|
| `SESSION_STARTED` | `hooks/aidlc-session-start.ts` | `source=startup` or `clear` |
| `SESSION_RESUMED` | `hooks/aidlc-session-start.ts` | `source=resume` |
| `SESSION_COMPACTED` | `hooks/aidlc-validate-state.ts` | Emitted at PreCompact (not at next SessionStart) to avoid duplication |
| `SESSION_ENDED` | `hooks/aidlc-session-end.ts` | Includes `Reason` field from Claude Code, and `Session` when the payload names the chat |
| `HUMAN_TURN` | `hooks/aidlc-record-human-turn.ts` (+ per-harness prompt-submit adapters) | One per observed prompt-submit or answered-widget seam unless the driver declares `AIDLC_UNATTENDED=1` or the prompt arrives in a swarm worker's worktree (a worker's brief is the conductor's, not a person's turn, and the worktree record merges back into a main record whose merge refuses every authority row); the approval/interview gate requires one since the last gate resolution, and a stage gate one sent since the stage started and after the gate was shown (or the message the agent names with `--message`). A turn that was only a command to AIDLC (an AIDLC command (`/aidlc ...`, `/aidlc-<runner> ...`, `$aidlc ...` with a flag, scope, verb or noun that `next` reads; words alone after `/aidlc` or `$aidlc`, such as `/aidlc approve the code plan`, are a reply kept without the entry, and so is other text that starts with a slash), or a typed switch) carries `Reply: command`: it is presence for what the command asks for, but a decision on an open question (a stage gate, an answer, a Plan Approval correction, a recovery ask) does not count it as a reply, and the refusal tells the conductor to carry out the command and leave the question open. A question about a switch ("skip plan approval?") is the agent's to answer and carries no mark; an older record's `Reply: question` for one is read the same way as a command turn. A turn sent while another engine question (where the work belongs, a new-work offer, which record) was on screen, asked and not yet answered by the command it handed out, carries `Open Question: <ask type>` (a chat's reply to the question after an update that its start put to it carries `Open Question: update-commit`, except while the code plan question is the open step, which takes it as before): by default a decision on a question beneath leaves it out, and the conductor names its message with `--message <id>` when it answered one. This is presence/freshness evidence, not an authenticated transcript or proof that later caller-supplied decision text was authored by the human. On finished work (Completed or Archived, with no run on its own open there) the hook writes no turn and keeps only the message record, so when no turn on the record stands, the presence owner (`standingPersonTurn`, which every check built on `personTurnStands` reads) takes this chat's message kept since the work's latest `WORKFLOW_COMPLETED` row, or, on work archived while it ran (before it finished, or during a redo, as the state's `Archived From` says), its latest `WORKFLOW_ARCHIVED` row; a record with neither has none. The row's optional `Message Id:` names the message record the hook wrote for the turn (`aidlc/.aidlc-engine/sessions/messages/<id>.json`: the words as delivered and the typed settings); rows without it are read as before. Its optional `Open Questions` and `Questions Digest` say which questions were still listed where the person replied and what each entry of the stage's questions file said then, read from the open-question index the audit writer keeps (`noteQuestionRow`, `tools/aidlc-questions.ts`). A question leaves that list when the row that answers it is written, except a stage's own questions (its stage questions, the answer-mode question, the learnings note, Assumption Confirmation and artifact reuse), which stay listed until the stage's gate is approved, since one reply may answer part of a batch: an answered question can still be listed, so an id there does not mean the question is unanswered; the claim-sources check reads the Assumption Confirmation entry of the reply that accepted that list, and nothing else decides on them yet. |
| `HOST_TURN` | `hooks/aidlc-record-human-turn.ts` (the Kiro CLI, Kiro IDE and Copilot adapters decide for their hosts); `tools/aidlc-claude-turn-origin.ts` (`settleClaudeTurns`) | Never a human turn: a prompt the host made for the agent (a Kiro Workflows brief or finish notice, a Kiro sub-agent synthesis prompt, a Claude Code background-task notification, subagent hand-back, scheduled wake-up, another Claude session's message, the Claude desktop app's own events, quit note or session brief, a Stop reason Copilot sends back, the GitHub Copilot CLI notice that a shell command has completed) reached the prompt-submit seam and was not counted as the person's turn. Told apart by the host's own record, by the adapter's own record of what it sent (Copilot's Stop reason), or by the whole host sentence or element (Copilot's notice); anything unknown is a person's turn. Fields: optional Session, `Origin: host`, Reason, Source (`record`, `template`), optional Message Id; never the prompt text, and no message record is written for it. One with a Message Id takes back that message's `HUMAN_TURN` (a Claude Code wake-up, settled once Claude Code's own row for it is on record): no reader counts that turn, its message record is removed and the replies kept for it are withdrawn. `HUMAN_TURN` rows carry `Origin: person` and `Source: typed` or `picker` |
| `SUBAGENT_COMPLETED` | `hooks/aidlc-log-subagent.ts` | Records subagent completion via SubagentStop hook; reserved from the public audit CLI, so only the hook that saw the host's completion writes it. For a reviewer with open review requests, `Review File Digest` carries `<review file>=<sha256 or absent>` per request: what the reviewer left when it finished. A side-by-side Unit's review is recorded in the Unit's worktree while its reviewer runs from the main folder, so the main folder's row also carries the digest of each Unit's open request for that reviewer, read in the Unit's record, and a Unit's verdict reads the main folder's rows, in-flight ledger and hook health as well as its own. `log review --verdict` compares it with the bytes it records; a difference marks the verdict row `Review Edited After Reviewer: yes` (the verdict stands as the file reads) and the approval gate tells the person in one line that the review file was edited after the reviewer finished (under relaxed or off, as an accepted change said once with the verdict). No row of the request's reviewer with that digest since a request is what marks a verdict `Reviewer Finished Before Verdict: no` on a host that declares `agentFinishRecorded` (see `REVIEW_COMPLETED`) |
| `SUBAGENT_DISPATCHED` | `hooks/aidlc-log-subagent.ts` (`recordSubagentDispatch`, called by the deliver-stage-rules hook and for a forwarded SubagentStart) | Records that a helper was sent, for every dispatch the dispatch hook lets go (Claude Code, Codex, Copilot, Kiro CLI, opencode) and for each Task or delegate Cursor's and Kiro IDE's adapters let through; reserved from the public audit CLI. `Agent Type` is the dispatched agent (a crew's roles as one row, `unknown` when the dispatch names none; a Kiro reviewer copy is recorded under its request's reviewer with `Dispatch Agent`). The helper's `SUBAGENT_COMPLETED` closes it; one left open is a helper that has not come back. A review verdict reads them off Claude Code (see `REVIEW_COMPLETED`) |
| `SUBAGENT_PROMPT_UNMATCHED` | `tools/aidlc-audit.ts` | Advisory, never a human turn: the Copilot adapter's `record-human-turn` saw a prompt within seconds of a subagent start in the same chat that matched no recorded subagent brief. The prompt is not counted as the person's turn (`Counted: no`); the Reason says whether no brief matched or the brief record could not be read |
| `REVIEW_VERDICT_DICTATED` | reserved (no longer written; historical rows only) | No longer written. Earlier releases had the plan-approval guard record a reviewer dispatch whose brief carried a rendered `**Verdict:**` line. The reviewer now says so itself: its review file carries one rendered `**Verdict Dictated:** yes\|no` line, which `log review --verdict` records as written on `REVIEW_COMPLETED` (`Review Verdict Dictated`); on `yes` the verdict command says in one line that the reviewer was told what to conclude before it looked, and the approval gate says it once more under strict. Fields of the historical rows: `Agent Type`, `Verdict`, `Tool`, `Request Id`. Kept registered so audits and worktree deltas written before still read and merge |
| `REVIEWER_SCOPE_BLOCKED` | `hooks/aidlc-reviewer-scope.ts` | A per-unit reviewer's tool call refused for reaching into sibling units' `construction/` paths (the reviewer-module read-scope bound); one row per refusal |
| `REVIEW_FREEZE_BLOCKED` | `hooks/aidlc-review-freeze.ts` | A file-tool or shell reviewed-output write refused because it would invalidate a fresh terminal review receipt before the gate (READY or terminal NOT-READY under the effective class); summary-owned questions are excluded unless explicitly named by `review_artifact`; one row per refusal |
| `PLAN_APPROVAL_BLOCKED` | `hooks/aidlc-plan-approval-guard.ts` | A code-generation developer-agent dispatch or workspace mutation refused because the active unit or zero-Unit stage target lacked a current fingerprinted plan, test instructions, Testing Contract, explicit approval, or matching worker-brief marker. Every refusal path of that guard writes it, one row per refusal, with `Reason` naming the cause (`plan-approval`, `rules-arriving`, `start-record`) and the `Tool`, `Target` and `Unit` the main block carries. A dispatch from a conversation that has not joined the workflow is refused without a row: it has no shard of its own |
| `STATE_TRANSITION_BLOCKED` | `hooks/aidlc-state-transition-guard.ts` | A delegated agent's lifecycle or routing command refused because only the main workflow session may change stage status or routing. Carries `Guard`, `Reason` (`delegated-lifecycle`), `Tool`, the refused `Target` command and the `Session` it came from; one row per refusal |
| `STAGE_RULES_BLOCKED` | `hooks/aidlc-deliver-stage-rules.ts` | Stage rules not delivered to a subagent, either because the assembled brief exceeded the hook output limit (`Reason: oversize`) or because a required rule file could not be read (`Reason: rules-unreadable`), with the `Session`; one row per refusal |
| `SYSTEM_INSTALL_BLOCKED` | `hooks/system-install.ts` (called by the plan-approval guard) | An OS package manager install (`apt-get install`, `dnf install`, `brew install`, `winget install` and the like, with or without `sudo`) held at any stage, or in an isolated run, under every Guard Policy: no turn of the person's stands since the last decision, no message of theirs is named for its packages (`SYSTEM_INSTALL_REQUESTED`) and no one plan they approved names it (a plan built with plan approval off names nothing). Carries `Guard`, `Reason` (`system-install`), `Tool`, the command as `Target` (one line, cut at 160 characters), `Stage` and the `Session` when the host names the chat; one row per hold |
| `SYSTEM_INSTALL_ALLOWED` | `hooks/system-install.ts` (called by the plan-approval guard) | The same kind of install was let through because the person's turn stood behind it (the host's own prompt or `sudo` can still stop the command) (their own request, or their go-ahead after the hold), or the message the agent named for its packages still stands. Carries `Stage`, `Command`, the turn's or the named `Message Id`, their words as `Person Reply`, and the `Session`; it says the message stood, never that they approved. Reserved from the public audit CLI |
| `ASKED_CHANGE_ALLOWED` | `hooks/aidlc-plan-approval-guard.ts`, `hooks/aidlc-reviewer-scope.ts` | Where nothing is built at Code Generation (a Unit's build whose Code Generation is approved, or the lead's project while it waits on its Units, the wait `next` recorded with the board), a call let through because the person's turn stood behind it (their own request, or their go-ahead after the refusal), or in a Unit's build the message the agent named as asking for a change still stands (`UNIT_CHANGE_REQUESTED`). Also, at any stage, a collaborator sent again after the person's message was let through to replace the contribution file of a dispatch that had not reported back. Carries `Stage`, `Tool`, `Target` (the path or paths, or the command on one line), the build's `Unit` or the `Waiting` Units with their teams (none of `Stage`, `Unit` and `Waiting` for a contribution file), the turn's `Message Id`, their words as `Person Reply`, and the `Session`; it says the turn stood, never that they approved. Reserved from the public audit CLI |
| `SYSTEM_INSTALL_REQUESTED` | `tools/aidlc-log.ts` (`install`) | The agent named the person's message that asked for a system package install, one an approval or another decision had already used; the engine proved it as a request's and read none of its words. Carries `Packages` (a JSON list), `Message Id` and their words as `Person Reply`; an install of those packages runs on it while the message stands. Reserved from the public audit CLI |
| `UNIT_CHANGE_REQUESTED` | `tools/aidlc-log.ts` (`change`) | The agent named the person's message that asked for a change to a Unit built and approved, in the reply its approval had already used; the engine proved it as a request's and read none of its words. Carries `Unit`, `Message Id` and their words as `Person Reply`; a change to that Unit runs on it while the message stands, never on an unattended run. Reserved from the public audit CLI |
| `GUARD_DISABLED` | `hooks/aidlc-plan-approval-guard.ts`, `tools/aidlc-guard-switch.ts` | Either a tool call passed the Plan Approval guard because its deterministic off-switch environment variable was set while a workflow existed (hook rows carry `Guard` = `plan-approval-guard` and `Tool`; one row per streak, appended only when the newest row in the active shard is not already this event for the same guard), or `config-change --guard.<fence> off` lowered one fence for this piece of work (switch rows carry `Guard` = the fence, `Scope`, and `Source`). An off the person set themselves is recorded for the work even when its own plan already lowers that fence, so the work says whose decision it was (status reads `(set by you)` rather than crediting the plan) instead of leaving their switch with nothing behind it; a later Guard Policy word still clears per-check entries, as it always has; `Person Reply` is written only when the command carrying it out runs in the chat their words were typed in |
| `GUARD_STOOD_ASIDE` | `tools/aidlc-lib.ts` | A fence let an action through instead of refusing it, because the policy word, a per-run switch, or an environment kill switch had lowered it. The row is the evidence that stands in for the refusal, and the human hears one line beside it. The authority fields record who was working at the time; they are not what opened the fence. Carries `Guard` (the fence), `Authority` (`grant`, `instruction`, `none`), `Grant` (`turn-marker`, `marker-sequence`, `dispatch-stamp`, `none`), `Actor` (`main`, `subagent`, `unattended`), and optional `Stage`, `Tool`, `Details`. Written by `recordGuardStoodAside`, called by the fence hooks |

The human-turn hook is activated only through the dispatcher's hook route;
it does not authenticate who launched the dispatcher. Hooks and tool calls run
as the same user, and no harness gives a hook an identity a same-user process
cannot copy. The runtime-integrity check refuses recognized tool-call routes
to the hook and its records as defense in depth. The harness's permission model
and the person's review of what the agent runs are the outer boundary. See the
[hook reference](06-hooks-and-tools.md#hook-summary) for the recognized routes.

### Diagnostics and workspace

| Event | Emitter | Notes |
|---|---|---|
| `HEALTH_CHECKED` | `tools/aidlc-utility.ts` | `--doctor` run |
| `WORKSPACE_SCAFFOLDED` | `tools/aidlc-utility.ts` | Net-new directory tree created by init |
| `WORKSPACE_SCANNED` | `tools/aidlc-utility.ts` | Brownfield workspace detection complete |
| `WORKSPACE_INITIALISED` | `tools/aidlc-utility.ts` | State file materialized; carries `Project Type Source` (`workspace scan`, or `you` when creation had `--project-type`, or `the plan you approved` when that type is the one the approved composed plan chose over the scan's and the request carried none) |
| `WORKSPACE_RECLASSIFIED` | `tools/aidlc-utility.ts` | `workspace reclassify --project-type <t>`: the person said the work is a new project or existing code. Carries `Old Project Type` and `New Project Type` (each with who set it), optional `Message Id` and `Person Reply` (the person's message the agent named with `--message` as the one the type was said in, and its words), or `Conductor Summary` (words passed in the form before `--message`, the agent's own), `Scanned As` and the rescanned stack, optional `Repos Recorded`, and `Reverse Engineering` (`back on the plan`, `skipped`, or `plan unchanged`) |

### Documents

The DocumentKB is space-level, so all three land in one space-level shard even for
an intent-scoped document — the intent UUID is a field on the event, not the shard
selector.

That shard is **`spaces/<space>/intents/audit/`**, not `spaces/<space>/audit/`. The
`intents/` segment is inherited from `intentsDir()`, which is where every shard in a
space lives; the space-level shard is a sibling of the per-intent record dirs rather
than a directory one level up. An earlier version of this line documented the
shorter path, which does not exist on disk — measured by onboarding a document and
finding the written shard.

Workflow-authority readers enumerate only the resolved intent's shards. Consumers
that need space-level provenance request it explicitly; `--doctor --export` does so
and reads the space shard before the resolved intent shards, keeping document events
visible without widening lifecycle authority beyond the intent ledger.

All three ship with `tools/aidlc-knowledge.ts` (DocumentKB S1). Emitting verbs per event are listed in each row below — `onboard`, `sync`, `associate`, `dissociate`, `rebind`, and `summarize` all emit.

| Event | Emitter | Notes |
|---|---|---|
| `DOCUMENT_INDEXED` | `tools/aidlc-knowledge.ts` | From `onboard` and from `sync`'s fresh-document branch: a customer document entered the DocumentKB for the first time **Audit-last** (see "Audit-last for derived catalogs"): emitted only after every catalog write succeeds. |
| `DOCUMENT_UPDATED` | `tools/aidlc-knowledge.ts` | From `associate`, `dissociate`, `rebind`, `summarize` (`Change: summarized`), `onboard`'s edited-row branch, and `sync`'s moved/changed/retried branches: a new revision, re-extraction, move, summary publication, or intent-association change. A normal no-op emits nothing. An idempotent retry may emit `Change: audit-repair` or the missing association delta when it detects that a prior audit-last call committed the catalog but failed before provenance; this records the already-committed state rather than a new user mutation. **Audit-last** (see "Audit-last for derived catalogs"): emitted only after every catalog write succeeds. |
| `DOCUMENT_REMOVED` | `tools/aidlc-knowledge.ts` | From `sync`: the original is gone, so the row is tombstoned and extracted content deleted. The `metadata.json` tombstone is kept, so a later index rebuild does not resurrect the row as absent **Audit-last** (see "Audit-last for derived catalogs"): emitted only after every catalog write succeeds. |

All three land in the **space-level** audit shard even when the document is scoped to
an intent: a document outlives any intent, and its scope can move later, so filing
its provenance under whichever intent happened to be active would split one
document's history across shards and make it unreconstructible.

### Error and recovery

| Event | Emitter | Trigger |
|---|---|---|
| `ERROR_LOGGED` | `tools/aidlc-audit.ts` (`errorLoggedLine`, reached through `emitError` in tools/aidlc-lib.ts from every tool's `error()`, and from a state command run inside a report's process) and `hooks/aidlc-continue-workflow.ts` | Any tool CLI that calls `error(msg)` to exit non-zero, or the Stop hook's first delivery of a distinct engine error directive; both are best-effort and audit failure does not replace the caller's outcome |
| `RECOVERY_COMPLETED` | `tools/aidlc-state.ts` | `acknowledge-compaction --choice <continue|review|restart>` called by the conductor after the user answers the compaction-awareness AskUserQuestion |
| `COORDINATION_STOOD_ASIDE` | `tools/aidlc-audit.ts` (`appendCoordinationStoodAside`, called by the Copilot adapter's `guard-tool-call`) | Advisory: the adapter could not find or trust its coordination record for an AI-DLC command, so it let the command reach the engine instead of refusing it |

### Worktree

Pre-registered for v0.4.0; the three `WORKTREE_*` rows ship with `aidlc-worktree.ts` (milestone 7); `STATE_*` lands in milestone 9 (state fork/merge); `AUDIT_*` lands in milestone 10 (audit fork/merge). t48 forward check skips rows whose Emitter cell still reads `Reserved`.

New `Worktree path` values use `.aidlc/worktrees/bolt-<id8>_<slug>` and
`Branch name` records `bolt-<id8>_<slug>` verbatim. `<id8>` is the intent registry
UUID suffix shared with Unit claims; `Bolt slug` remains unchanged. Retained
source refs use `refs/aidlc/reviewed-source/<id8>/<slug>/<commit>`. See
[Bolt identity](../../core/knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity)
for naming, missing-UUID refusal, and provenance-gated legacy completion.

| Event | Emitter | Trigger |
|---|---|---|
| `WORKTREE_CREATED` | `tools/aidlc-worktree.ts` | Audit-first per-Bolt creation records the intent-scoped Worktree path and Branch name, immutable Base commit, `Base Source Listing`, and portable creating-repo selector (`Repo`, `-` for root); private worktree metadata also binds the canonical Git common-dir and adds `intentId8` and `branch` without changing version 1. Swarm prepare additionally stamps intent/Unit/batch/stage/floor provenance (subcommand: `create`) |
| `WORKTREE_MERGED` | `tools/aidlc-worktree.ts` | Bolt's worktree merged back to main on gate approval (subcommand: `merge`) |
| `WORKTREE_DISCARDED` | `tools/aidlc-worktree.ts` | Bolt's recoverable working-tree snapshot (or remaining branch tip) and reviewed source refs parked under `refs/aidlc/parked/<id8>/<slug>/<stamp>/` before audit emission; `Repo` records the same portable repository selector as creation (`-` for root), `Parked ref` records that namespace prefix and `Parked commit` the snapshot commit or branch tip (`-` when only reviewed refs remain). The live checkout and branch are then removed (subcommand: `discard`) |
| `STATE_FORKED` | `tools/aidlc-state.ts` | State file forked to worktree on Bolt start (subcommand: `fork`) |
| `STATE_MERGED` | `tools/aidlc-state.ts` | Worktree's state merged back to main on gate approval; alphabetical-slug tiebreak as defence-in-depth (subcommand: `merge`) |
| `AUDIT_FORKED` | `tools/aidlc-audit.ts` (`audit-fork`) | Audit log forked to worktree on Bolt start; audit-of-intent — emit precedes the byte-copy |
| `AUDIT_MERGED` | `tools/aidlc-audit.ts` (`audit-merge`) | Worktree's audit entries appended to main audit on gate approval; per-Bolt entry order preserved, cross-Bolt order reflects merge-completion order. Under the same lock, before any row lands, the review records named by the delta's `REVIEW_COMPLETED` rows are carried into the main intent record: only for a completion that descends from a `REVIEW_REQUESTED` row in the same delta, read without following symlinks, refused when hardlinked, oversize, or not hashing to the pinned digest, and never overwriting a record already present with different bytes. A merge that cannot carry a record refuses. |

Pre-upgrade legacy `bolt-<slug>` Bolts retain their old paths, branches, and ref
prefixes through merge, discard, and purge; new Bolts never use that shape.
`doctor` reports both. Legacy resolution requires exactly one causal-frontier
row among the selected intent's `WORKTREE_CREATED`, `WORKTREE_MERGED`, and
`WORKTREE_DISCARDED` rows for the slug. That row must name the legacy worktree
path, plus the legacy branch for a creation. Ordering uses timestamps and
same-shard append order, not shard filenames; an unreadable shard or ambiguous
frontier does not authorize legacy resolution.

A live legacy checkout also needs readable metadata: matching `intentRecord`
permits any of those frontier events, because merge/discard rows record intent,
not completed Git operations. Pre-P7 metadata without `intentRecord` requires an
open creation on the frontier; missing, unreadable, or foreign-intent metadata
never authorizes that checkout. With no legacy directory, any matching frontier
event permits cleanup-only resolution, but destructive verbs still verify Git
state. A cleanup-only swarm merge requires a creation row matching its resolved
path. Discard checks a remaining legacy branch tip against this intent's latest
discard's parked `/branch-tip` (falling back to `/head`), refusing a mismatch;
if the frontier is a creation, discard has not started and ordinary Git checks
apply.

When neither a legacy directory nor durable Git evidence remains, creation uses
the namespaced identity. Leftover branches or retained refs instead require
discard under their intent before creation. With no evidence for the selected
identity, discard refuses if another identity has a same-slug Bolt directory in
this checkout; only an absent same-slug directory permits `already-discarded`.
See [Bolt identity](../../core/knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity)
for the exact refusals. Cleanup refuses to delete a Bolt branch or its
retained/parked refs if the branch is checked out outside its own Bolt directory.
Stderr names the owner path; the audit records
`(checked out in another worktree of this repository)`.
Only correctly shaped retained reviewed-source and parked-source refs are
eligible for cleanup; unrelated nested or malformed refs are never deleted.

Namespaced and legacy restore/purge both require the selected intent's own
`WORKTREE_DISCARDED` rows to record the exact `Parked ref` and stamp. An
unrecorded requested stamp refuses with
`parked attempt <stamp> is not recorded by intent <record>`; other unrecorded
parks are ignored.

### Practices

Pre-registered for v0.4.0; emitters land in milestone 8 (stage 2.2 practices-discovery) and milestone 13 (Construction orchestrator runtime).

| Event | Emitter | Trigger |
|---|---|---|
| `PRACTICES_DISCOVERED` | `tools/aidlc-state.ts` `practices-event --type discovered` | Greenfield or brownfield lead draft + three spokes + human interview + lead integration completed; drafts await affirmation |
| `PRACTICES_AFFIRMED` | `tools/aidlc-state.ts` `practices-promote` | Team approved practices; content promoted from the intent's `inception/practices-discovery/` to `aidlc/spaces/<active-space>/memory/team.md` and `project.md` |
| `PRACTICES_OVERRIDE` | `tools/aidlc-state.ts` `practices-promote` (write-failure path) and `tools/aidlc-state.ts` `practices-event --type override` (bolt-plan-marker-conflict path) | Either promotion failed and the stage remains awaiting approval, or the active-space walking-skeleton stance overrode the current Bolt's marker |
| `PRACTICES_SECTION_EMPTY` | `tools/aidlc-state.ts` `practices-event --type empty` | Conductor read a practices section that returned empty; advisory-only, falls back to org defaults |

### Merge dispatch

Pre-registered for v0.4.0 in milestone 1; emitters land in milestone 13 via the new `aidlc-bolt dispatch-event` subcommand. The conductor brackets each aidlc-pipeline-deploy-agent dispatch — pre-call INVOKED, post-call RETURNED on successful YAML parse, FALLBACK on timeout / malformed-YAML / low-confidence.

| Event | Emitter | Trigger |
|---|---|---|
| `MERGE_DISPATCH_INVOKED` | `tools/aidlc-bolt.ts` `dispatch-event --event MERGE_DISPATCH_INVOKED` | Conductor dispatched aidlc-pipeline-deploy-agent via Task to determine merge strategy from team practices prose |
| `MERGE_DISPATCH_RETURNED` | `tools/aidlc-bolt.ts` `dispatch-event --event MERGE_DISPATCH_RETURNED` | Agent returned parsed YAML with strategy, target branch, confidence, and notes |
| `MERGE_DISPATCH_FALLBACK` | `tools/aidlc-bolt.ts` `dispatch-event --event MERGE_DISPATCH_FALLBACK` | Agent timed out or returned malformed YAML; conductor fell back to org defaults — critical observability hook |

### Sensors

The sensor dispatcher emits the five `SENSOR_*` events. When a gate fire gives no verdict and has no result row, the gate closes it with `SENSOR_COULD_NOT_RUN`, after a `SENSOR_FIRED` of its own if the dispatcher wrote none. Doctor emits the paired-coverage `GUARDRAIL_LOADED` row. Write-fired sensors dispatch from PostToolUse on matching paths. Gate-fired sensors dispatch once per existing declared deliverable (`upstream-coverage` and `claim-sources` once per output folder; at Reverse Engineering, `required-sections` and `upstream-coverage` once for the stage over every repository's files) before initial, revised, or approve-backstop recovered gate entry when a person will answer the gate; a gate the engine approves itself under Construction autonomy dispatches only blocking sensors. A blocking binding proceeds only on a verified pass; findings, unavailable execution, a check that could not run, malformed/mismatched verdicts, and budget overruns refuse. An override requires the logged offered choice, a human turn, the exact answer receipt, and matching `--user-input`; autonomous mode cannot override. Explicit and discovered artifact paths are canonically confined to the stage produce directories. Blocking declarations on write-fired sensors remain advisory in this release.

| Event | Emitter | Trigger |
|---|---|---|
| `SENSOR_FIRED` | `tools/aidlc-sensor.ts` `fire`; the gate (`fireGateSensors` in aidlc-state.ts), through `recordUnfinishedFire` in `tools/aidlc-sensor-record.ts` | Dispatcher invoked a sensor against a stage output from a matching Write/Edit or gate-boundary dispatch; for a gate fire whose dispatcher wrote no row and gave no verdict, the gate writes it with the paired `SENSOR_COULD_NOT_RUN` |
| `SENSOR_PASSED` | `tools/aidlc-sensor.ts` `fire` | Sensor completed and reported no findings (also covers tool-unavailable and a failure whose detail file could not be written; `Note` field discriminates) |
| `SENSOR_FAILED` | `tools/aidlc-sensor.ts` `fire` | Sensor completed and reported findings; detail file written at `<record>/.aidlc-engine/sensors/<stage-slug>/<sensor-id>-<fire-id>.md` (in the intent's record dir) |
| `SENSOR_COULD_NOT_RUN` | `tools/aidlc-sensor.ts` `fire`; the gate (`fireGateSensors` in aidlc-state.ts), through `recordUnfinishedFire` in `tools/aidlc-sensor-record.ts` | The check could not run: its script could not start, exited non-zero (not 127), was stopped by a signal, or printed no verdict; `Note` carries the reason. A gate fire whose dispatcher gave no verdict and left no result row is closed this way by the gate (`Note: dispatch-error: <reason>`); a result row the fire already wrote is kept. Never a pass and never a failure; the gate names it in one line |
| `SENSOR_BUDGET_OVERRIDE` | `tools/aidlc-sensor.ts` `fire` | Sensor exceeded its configured cap (registry / binding / depth-derived per the three-layer cap model) and was terminated or skipped |
| `GUARDRAIL_LOADED` | `tools/aidlc-utility.ts` | Guardrail loader resolved the scope-hierarchical guardrail set for the active workflow (org → project → phase → stage); doctor's paired-coverage check reads from this event |

### Learning loop

Pre-registered for v0.5.0 in milestone 4; `MEMORY_EMPTY` emitter lands in milestone 8 (`aidlc-runtime.ts compile`). The §13 Learnings Ritual writes a per-stage memory.md during execution; on stage approval, the runtime-graph compile reads memory.md and emits `MEMORY_EMPTY` for any stage with zero non-blank entries under the four standard headings. milestone 12's learning-gate tool (`aidlc-learnings.ts persist`) emits `RULE_LEARNED` when a kept learning lands as a dated practice entry in `aidlc/spaces/<active-space>/memory/{project,team}.md`, and `SENSOR_PROPOSED` when a learning installs a sensor binding (manifest + originating stage `sensors:` frontmatter). Doctor reads these rows for diary-discipline observability.

| Event | Emitter | Trigger |
|---|---|---|
| `MEMORY_EMPTY` | `tools/aidlc-runtime.ts` | Stage approval's runtime-graph compile found memory.md missing or with zero non-blank entries under §13's four headings |
| `RULE_LEARNED` | `tools/aidlc-learnings.ts` | The learning gate persisted a kept learning as a dated practice entry to `aidlc/spaces/<active-space>/memory/{project,team}.md` |
| `SENSOR_PROPOSED` | `tools/aidlc-learnings.ts` | The learning gate scaffolded a project-tier sensor manifest and bound it to the originating stage's `sensors:` frontmatter |

### Swarm

The swarm taxonomy has nine events. Eight emit from the stateless referee `aidlc-swarm.ts`: `prepare` captures the exact stage-attempt token, stamps it into worktree creation metadata, and forks the batch, first recording any fallback to the subagent floor; `finalize` requires that token to remain current, re-verifies every claimed Unit, snapshots its exact declared record artifacts plus bound source manifest, merges those records and AIDLC metadata, and emits convergence/failure, baton, and batch rows; `allow-change` and `take-over` each record the person's request. `SWARM_SOURCE_MERGED` emits later from `aidlc-worktree.ts merge`, after the immutable reviewed application source lands in main. It correlates durable worktree provenance with the exact current Bolt, batch, stage, and run floor, then links the main checkout from the stage baseline, the prior attempt's accepted rejection fingerprint, or the previous current-attempt aggregate. Authority-path comparison canonicalizes filesystem aliases. Pre-binding fieldless convergence retains historical branch-merge behavior; modern convergence does not advance routing until its source-merge authority exists. The `check` subcommand remains advisory and emits nothing. The conductor handles `invoke-swarm` as an orthogonal directive kind beside the stage `mode` enum; it does not activate the reserved `agent-team` mode.

Swarm commands use the session's active workflow. Explicit `--intent`/`--space`
must name that workflow; a mismatch refuses before mutation or audit emission.
Post-finalize source merge recovers the creating repository from durable
authority, not the intent: it uses the selected workflow intent. See
[Bolt identity](../../core/knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity)
for the selector refusal.

New `SWARM_STARTED` resume rows use `Resume execution fingerprints` for the
content each Unit resumed with, which may not have been newly approved (older
rows name it `Resume approvals`); neither field supplies a new human approval.
A plan approved again after the resume is handed to the resumed build by
`prepare --resume-existing`, as `prepare` hands it to a build prepared in the
same attempt; the row keeps the content the Unit resumed with.

| Event | Emitter | Trigger |
|---|---|---|
| `SWARM_STARTED` | `tools/aidlc-swarm.ts` | Swarm referee `prepare` captured the exact attempt, the full attempt-bound Unit obligation set, and forked one batch of dependency-linked Units; where the host names its chats the row's `Session` is the chat that started the batch, and `next` in another chat of this clone says in one line that its other chat started building the Units and hands out nothing to run for them |
| `SWARM_UNIT_CONVERGED` | `tools/aidlc-swarm.ts` | A swarm Unit re-verified green and untampered, copied its exact declared record artifacts plus bound `source-manifest.json` into the main record, merged the worker's other edits to the intent's record into the main record's copies line by line (never the state, the audit, `runtime-graph.json`, `.aidlc-*` files or any Unit's own stage folder; a file that cannot be merged keeps the main copy, the Unit's version is saved under its stage folder's `not-merged/`, and finalize returns one `change_notices` line for it without failing the Unit), and merged its AIDLC metadata back. Unless the row explicitly carries `Source Freshness Bypass: true`, finalize also verified the configured post-Bolt reviewer receipt, current `Source Fingerprint` and `Unit Source Fingerprint`, and the attested raw-aware base-to-worktree footprint against reviewed manifest claims before recording the immutable `Source Commit`. A bypass row omits those freshness guarantees and requires `AIDLC_SKIP_SOURCE_FRESHNESS=1` again at source merge. |
| `SWARM_SOURCE_MERGED` | `tools/aidlc-worktree.ts` | The exact current-attempt immutable reviewed source landed in the creating repository and extended the aggregate source fingerprint chain. The row carries that immutable `Source Commit` plus the portable `Repo` selector; settled completion requires it to match the Unit's latest convergence, requires one row per converged Unit, and verifies the final main checkout. Where the `Source Commit` is not in the repository (a clone, or the machine that built the batch once Git prunes it: after a squash landing deletes its ref, nothing keeps it), the batch checkpoint reads the Unit's tree from the row's `Merge commit` instead, but only for a Unit with no change kept at finalize (a `CHANGE_ACCEPTED` row finalize wrote: in the shard of the Unit's `SWARM_UNIT_CONVERGED` row, before it; a row a later review scan wrote, such as for a written review not on this machine, is not one), and only when that tree gives the review's `Unit Source Fingerprint`. Where the landing does not stand in, the checkpoint checks the Unit's manifest at that commit and reads what was reviewed from the review's committed listing (`construction/<unit>/code-generation/reviewed-source-<hash12>.tsv`) when the Unit's `SWARM_UNIT_CONVERGED` row carries the review's `Source Fingerprint`, the review's row carries `Source Listing` (a row written before line endings were read as LF has none, and its listing can name a CRLF file's raw bytes), the listing hashes to the review's `Unit Source Fingerprint`, and its header names the record's `source-manifest.json`. There each file's executable bit is compared as git on that machine compares it: where git keeps none (`core.fileMode` false, as Git for Windows sets it), a file's two modes read as one, so under `strict` a change of the bit alone is not noticed there, as git does not notice it; where git keeps the bit, a file the listing names as not executable that the landing and the checkout hold as executable, with the same content, reads as reviewed, since a review made on Windows lists every file as not executable. Any other Unit reads as it does without the commit. The row also carries `Settled by hand`: the files the landing settled by hand where it clashed, or `-` when none (a row an earlier release wrote has no such field). Under `strict`, a Unit whose claimed files differ from its `Source Commit` but match what its own landing left (the row's `Source Listing`, else the tree at its `Merge commit`) counts as checked at the batch checkpoint when its row says `Settled by hand: -` and names each such file under `Landed changes`: what the person's git did as the Unit landed, or a fix staged for a landing their hook refused, is not a change after the check; a file settled by hand, or one git merged from both sides, still is, and a row without the field reads as before. Under `relaxed` or `off`, a Unit's files that changed after the check are kept with a `CHANGE_ACCEPTED` row, and the checkpoint returns that row's line only when one of its files is not named under `Settled by hand` on a landing of the batch made on this clone (a row in this clone's own audit shard; a row that names 20 files and then `+N more` names none here). |
| `SWARM_UNIT_FAILED` | `tools/aidlc-swarm.ts` | A swarm Unit failed the `finalize` re-verify (not claimed, claimed-but-red, tampered, or missing its configured reviewer receipt) |
| `SWARM_BATON_RETURNED` | `tools/aidlc-swarm.ts` | A swarm Unit returned the baton to the conductor for orchestrator-mediated coordination |
| `SWARM_COMPLETED` | `tools/aidlc-swarm.ts` | All Units in the batch finished (converged or failed); batch closed |
| `SWARM_DEGRADED` | `tools/aidlc-swarm.ts` | `AIDLC_USE_SWARM=1` was requested but the Workflow tool was unavailable; the conductor ran the subagent floor |
| `MAIN_CHECKOUT_CHANGE_ALLOWED` | `tools/aidlc-swarm.ts` | Under a strict Guard Policy, while the Units are built in parallel, `allow-change` recorded the person's request for files in the main checkout, with the message they asked in; the guard lets those writes in and the landings keep them |
| `SWARM_TAKEN_OVER` | `tools/aidlc-swarm.ts` | `take-over` recorded the person's request, with the message they asked in, to build in this chat a side-by-side batch another chat of this clone started; `next` hands this chat the batch from then on |

### Commit provenance

One enrichment event. `aidlc attest anchor` records that a commit was observed to land reviewed source claims — one row per involved intent per (commit, repo), deduplicated on re-anchor and skipped when a `SWARM_SOURCE_MERGED` receipt already binds the same (commit, repo). `aidlc attest resolve` never reads these rows: attribution is a pure function of committed content, so an unanchored commit resolves identically. See the [commit provenance chapter](20-commit-provenance.md).

| Event | Emitter | Trigger |
|---|---|---|
| `SOURCE_COMMITTED` | `tools/aidlc-attest.ts` (runAnchor — the explicit `anchor` verb, or the opt-in session-start sweep under `AIDLC_SESSION_ANCHOR=1`) | A commit's changed paths were attributed to reviewed units by an `anchor` invocation (or by the opt-in session-start sweep) |

Every event in the taxonomy is either backed by a real emitter or marked `Reserved (v0.4.0 PR N)` / `Reserved (v0.5.0 PR N)` / `Reserved (v0.6.0 PR N)` for a pre-registered upcoming consumer. The drift test enforces both halves — the `Reserved` early-skip applies only while the cell literally contains "Reserved"; consumer PRs replace it with the real emitter file path in the same commit they ship the emit call.

---

## Audit-first atomicity

State-mutating commands emit their audit entries **before** mutating the state file — with two documented exceptions: the audit-of-intent group below (audit first, side-effect second, for outcomes that cannot be checked before emission) and the DocumentKB catalog events (audit **last** — see "Audit-last for derived catalogs"). Two consequences:

1. If audit emission fails (lock timeout, disk error, invalid event type), the tool throws before touching state. The state stays at its previous value; audit.md stays clean.
2. If state writing fails *after* audit emission, the audit has an "intent" entry but the state didn't move. The drift is visible and diagnosable; `--doctor` surfaces it.

`config-change` and both the different-scope and same-scope paths of
`scope-change` use one shared settings applier. Under one `withAuditLock`, the
caller reads the selected state, validates and computes the whole candidate,
appends its `AuditEntryInput[]` through `appendAuditEntries` in caller-held-lock
mode, and writes state once. When either path moves the Guard Policy value,
`assertChangeControlLedgerWritable` runs before any write; both keep the check
keyed on a `GUARD_POLICY_SET` row being in the batch. `GUARD_POLICY_SET`, `GUARD_DISABLED`
and `GUARD_RESTORED` fence-switch rows, and `CEREMONY_SET` rows are built by the
utility applier, not separate setter wrappers; lib's `appendGuardPolicySetRow`
remains the emitter for effective memory observations. Only real stored field/source changes produce setting
rows or update `Last Updated`; no-op commands do neither. As with other
audit-first mutations, a state-write failure after a successful batch leaves
visible audit/state drift, not a silently partial sequence of setting writes.

The case `test("65: approve is audit-first ...")` in `tests/unit/t17.test.ts` proves this for `approve`: chmod'ing audit.md to read-only forces an audit failure and asserts the state file stays at `[?]` (not `[x]`). The same invariant holds for `gate-start`, `reject`, `revise`, `skip`, `advance`, `complete-workflow`, `reuse-artifact`, `aidlc-bolt.ts set-autonomy`, and `aidlc-state.ts fork` / `aidlc-state.ts merge` (the v0.4.0 milestone 9 state fork/merge subcommands — see `tests/unit/t76.test.ts` for the equivalent chmod-the-lock-dir Part A and chmod-the-target-after-emit Part B proofs).

State fork/merge are deliberately NOT in the audit-of-intent exception below: re-reading and re-writing a state file is idempotent (unlike `git worktree add`, which leaves the worktree present after a kill-9 between emit and git), so the strict invariant applies cleanly. A failed state write after a successful audit emit becomes a phantom `STATE_FORKED` row that doctor (v0.4.0 milestone 15) reconciles against the worktree's record-dir `aidlc-state.md` existence.

### Audit-last for derived catalogs (`DOCUMENT_INDEXED`, `DOCUMENT_UPDATED`, `DOCUMENT_REMOVED`)

The DocumentKB events invert the ordering: `aidlc-knowledge.ts` collects them during a commit and emits them **only after** `index.json`, every `metadata.json`, and every `content.md` write has succeeded. This is the one place in the framework where audit follows state, and it is a deliberate consequence of the catalog being **derived**.

Workflow state is authoritative — nothing can rebuild `aidlc-state.md`, so an audit row recorded ahead of a failed write leaves a phantom entry that `--doctor` can reconcile against the state file, and that diagnosable drift is the better trade. The DocumentKB catalog is the opposite: it is reconstructible from disk, because `sync` rebuilds a lost `index.json` from the surviving per-document `metadata.json` records, tombstones included. So the two failure modes are not symmetric here:

- **Audit before state** (rejected): a `DOCUMENT_UPDATED` row asserting a revision the catalog never took. Every later reader of the ledger — `--doctor`, an export, an agent citing provenance — is misled by a change that did not happen, and no rebuild removes the false row.
- **Audit after state** (chosen): a committed catalog change with no ledger row. The catalog itself remains authoritative; an idempotent retry rewrites any missing derived metadata and emits a repair row that describes the already-committed source/digest/scope. The missing row is therefore recoverable without inventing a state transition that did not occur.

A missing entry understates what happened; a phantom entry asserts something untrue. For a derived artifact that can be rebuilt, understating is the safer failure. The same reasoning does not extend to any authoritative state file, which is why this exception is scoped to these three events and not generalised.

### Audit-of-intent semantics (`WORKTREE_*`, `AUDIT_*`, and merge-dispatch `MERGE_DISPATCH_INVOKED`)

Audit-of-intent semantics apply to side-effects whose outcome cannot be checked before emission — including disk operations (worktree creation / removal, audit byte-copy) and LLM Task dispatch (aidlc-pipeline-deploy-agent). The emitting tool writes the audit entry first, then performs the side-effect. If the side-effect fails after the emit, the tool calls `emitError` with the slug embedded in the message (`[slug=<slug>]`); the audit-fork / audit-merge handlers additionally tag failures with `[fork-emitted:<timestamp>]` so `--doctor` (v0.4.0 milestone 15) can distinguish "intent recorded, side-effect never landed" from earlier failure modes. For `MERGE_DISPATCH_INVOKED`, doctor reconciliation matches orphan INVOKED rows to a missing `MERGE_DISPATCH_RETURNED` or `MERGE_DISPATCH_FALLBACK` partner via slug + timestamp window (no correlation tag needed because the LLM Task call has no disk artifact to sequence against). `appendAuditEntry` records an `ERROR_LOGGED` entry on disk-side-effect failure; doctor reconciles audit drift at observation time.

| Event group | Emitter | Ordering and effects |
|---|---|---|
| `WORKTREE_CREATED`, `WORKTREE_MERGED` | `tools/aidlc-worktree.ts` | Audit emit, then `git worktree add` or `git merge` + cleanup |
| `WORKTREE_DISCARDED` | `tools/aidlc-worktree.ts` | Snapshot and park the head plus all reviewed source refs first; emit the audit row second; force-remove the live checkout, delete its branch, and compare-delete the original reviewed source refs last |
| `AUDIT_FORKED`, `AUDIT_MERGED` | `tools/aidlc-audit.ts` | Audit emit, then `mkdir -p` + `copyFileSync` of main audit or `appendFileSync` of worktree-audit delta to main audit |
| `MERGE_DISPATCH_INVOKED` | `tools/aidlc-bolt.ts` `dispatch-event` | Audit emit, then `Task(aidlc-pipeline-deploy-agent, ...)` LLM dispatch — the side-effect is the LLM call itself; success is observed via the matching `MERGE_DISPATCH_RETURNED` or `MERGE_DISPATCH_FALLBACK` post-call emit |

Discard sets aside tracked and untracked, non-ignored working-tree content with a
temporary Git index and `commit-tree`. Regular files with configured clean filters
or `working-tree-encoding` retain raw bytes, bypassing those transformations. A
regular file whose name is not valid UTF-8 and carries a `filter`, `text`, `eol`,
`ident`, or `working-tree-encoding` attribute (neither unspecified nor unset)
cannot be parked. Discard refuses before teardown, leaving the live attempt
intact, with this attribute-specific message:

```text
cannot park file with a non-UTF-8 name and a content-transforming attribute (<attr>=<value>): <name>; rename the file or unset its <attr> attribute
```

Such names without these attributes can be saved normally.
All parked copies must exist before
`WORKTREE_DISCARDED` can be emitted; if parking or audit emission fails, teardown
does not start. The row's `Parked ref` names
`refs/aidlc/parked/<id8>/<slug>/<UTC-YYYYMMDDTHHMMSSZ[-N]>`, whose `/head` points to
`Parked commit` and whose `/reviewed-source/<commit>` refs preserve the reviewed
source evidence. When only the branch remains, `/head` preserves its ordinary
committed blobs and a matching `/branch-tip` marker is created. Snapshot parks
have `/snapshot` pointing to the same commit as `/head` and also retain the
original branch OID at `/branch-tip` for cleanup-only retry checks.
Discard JSON retains `parked_ref` and `parked_commit` and adds `parked_stamp`
(the exact stamp), `parked_mode` (`snapshot`, `branch-tip`, or `evidence-only`),
and `parked_repo` (`null` for the project root, otherwise the sibling repository
name). When only reviewed source refs remain, the descriptor reports
`parked_mode: "evidence-only"`, `parked_commit: "-"`, and the retained ref,
stamp, and repository; there is no `/head` to restore.
`aidlc engine worktree restore --slug <slug> --parked <stamp> --repo <name|.> --intent <record-dir-name> --space <space>`
recovers a saved head in an isolated restored checkout; omit `--parked` to select
the latest saved head. Selecting an evidence-only attempt refuses, even with
`--raw`, with `no restorable files were parked for <slug> <stamp>; only review evidence was kept`.
For a saved head it checks the bare `--raw` flag first, then `/snapshot`, then
`/branch-tip`. Legacy parks have neither marker for either shape: an unmarked
head is a snapshot only if its commit author is exactly `AI-DLC`, its email is
`aidlc@localhost`, and its legacy subject starts with `aidlc: parked bolt-<slug> at `.
The identity check ignores Git replacement objects; all other unmarked heads
are branch tips. Snapshots and explicit `--raw` write parked blobs byte-exact
without smudge/process filters or working-tree-encoding conversions; regular-file
blobs stream directly to disk and only symlink targets are buffered. Branch tips
use Git's ordinary checkout, applying filters and encoding conversions; a
required failing filter fails the restore with Git's message.
JSON `restore_mode` reports `raw-requested`, `snapshot`, `branch-tip`,
`legacy-snapshot`, or `legacy-branch-tip`, respectively. `raw_bytes` is `true`
for byte-exact materialization and `false` for ordinary Git checkout;
`materialized` counts regular files and symlinks only in raw mode and is absent
for ordinary checkout. Raw-restored filtered paths may show as modified
under their own filter. Submodule gitlinks become empty directories;
submodule checkouts are not restored. Ignored untracked files are not backed up;
tracked files matching ignore patterns remain included. Git's eol/`text=auto`
normalization during parking is the other explicit exclusion: CRLF bytes
normalized at park time are not recoverable, even with `--raw`.

`aidlc engine worktree purge --slug <slug> [--parked <stamp> | --older-than <days>]`
explicitly removes matching parked refs, including `/head`, `/snapshot` or
`/branch-tip`, and reviewed source refs. Without a selector it removes all stamps
for the selected intent's Bolt; `--parked` selects one exact stamp. `--older-than` accepts
nonnegative finite days, including fractions, and selects only attempts strictly
older than the threshold. The age comes from the UTC `YYYYMMDDTHHMMSSZ` timestamp
in the stamp, independent of any `-N` collision suffix and of commit dates; an
attempt exactly at the threshold is retained. A strict shared calendar parser
rejects impossible dates and times instead of normalizing them. Age-filtered
purge preserves unparseable stamps and lists them in `skipped_unparseable`.
Success JSON always includes that array, empty unless `--older-than` skips
unparseable stamps; exact-stamp or all-stamp purge can remove them.
`--parked` and `--older-than` are mutually exclusive. Purge refuses while a
corresponding restored checkout exists
or is registered with Git, including moved checkouts. Restore and purge accept
`--repo <name>` for an existing sibling Git repository or `--repo .` for the
project root, independently of the current intent's repo list. An exact restore
stamp found in only one repository selects it before generic slug ambiguity.
Both `WORKTREE_CREATED` and `WORKTREE_DISCARDED` emit `Repo`: the recorded sibling
name, or `-` for the project root. A discard row preserves this provenance even
when its creation row is unavailable. Recovery admits valid Git repositories
named in the same slug's creation or discard audit `Repo` fields even when those
sibling names are symlinks: the framework may recover exactly where it recorded
the attempt's worktree or parking. That admission is slug-scoped; records for
other slugs never widen this slug's repository set. Membership in a current or
historical intent's repo list alone cannot admit a symlink. Intent-list
candidates and unrecorded discovered siblings must be real immediate child
directories whose canonical paths stay directly under the canonical workspace
root (`isWorkspaceRepoDir`); arbitrary paths and symlink aliases without the
same-slug audit provenance are refused. Both commands reject unknown
and duplicate flags before selection or mutation; `--raw` is a bare restore-only
flag. This does not change live create/discard selectors. Neither command adds
an audit event or repurposes the live Bolt path or branch.

Successful `bolt abort` JSON retains `reason: "aborted"` and echoes the supplied
`--reason` in the additive `abort_reason` field; its audit row still records
`Reason: aborted`. The result always includes `parked_ref`, which is `null` when
nothing was parked, including without `--discard`. Only a non-null `parked_ref`
adds the saved descriptor's `parked_stamp`, `parked_mode`, and `parked_repo`.
For a restorable attempt, `restore_operation` is an `EngineInvocation` with route
`worktree` and args `["restore", "--slug", slug, "--parked", stamp, "--repo", repo ?? ".", "--intent", recordDirName, "--space", space]`.
The repository selector is always present: the sibling name or `.` when
`parked_repo` is `null`. The appended `recordDirName` and `space` selectors bind
the operation to its owning intent, even after the active intent changes.
`restore_hint` is optional human display text rendered
from that operation by `renderEngineInvocation`, with the installed channel's
native/source prefix, harness validation, and shell-safe argument quoting.
If rendering throws, abort omits the hint and returns the reason in
`restore_hint_error`; the typed operation remains. A missing hint is not an
evidence-only classification.
Snapshot mode reports
`parked_excludes: ["ignored files", "eol/text=auto normalization"]`; branch-tip
mode reports `["uncommitted files (no working tree existed)"]` instead.
Evidence-only mode keeps all four descriptor fields but omits
`restore_operation`, `restore_hint`, `restore_hint_error`, and `parked_excludes`
because no working files could be saved.

If a saved namespace is known but its discard descriptor is missing, the
fallback retains `parked_ref` and derives `parked_stamp` from its namespace
only when the stamp parses strictly; otherwise `parked_stamp` is `null`.
It sets `parked_mode` and `parked_repo` to `null`: legacy output does not
establish either. It omits `restore_operation`, `restore_hint`,
`restore_hint_error`, and `parked_excludes`, rather than guessing a repository,
selecting a later attempt, or offering to restore evidence-only refs.
Instead, `recovery_hint` asks the human to run doctor to list set-aside attempts
and their exact restore commands. The hint is plain guidance, not an executable
operation. Unknown mode does not establish what files were saved, so the conductor
must not make that claim or offer restoration. If no namespace was saved,
`parked_ref` is `null`; `parked_stamp`, `parked_mode`, `parked_repo`,
`restore_operation`, `restore_hint`, `restore_hint_error`, `parked_excludes`,
and `recovery_hint` are absent.
Offer restoration only when `restore_operation` is present. When the human
asks for the attempt back, invoke its `worktree` route through
`{{INVOKE}} engine worktree <args...>`, passing each listed arg exactly as a
separate argv argument. Never join args into a shell command, execute the
display-only hint, or reconstruct a latest-attempt selection. A rendering error
does not withdraw the restoration offer.
This changes no abort arguments, command admission, or human-consent
requirement. Restoring files later never revives the aborted lifecycle or its
review authority.

Doctor lists saved `/head` entries and actual reviewed source refs
informationally, with slug, exact stamp, age in days, mode (`snapshot`,
`branch-tip`, `legacy`, or `evidence-only`), restored checkout ownership, and typed
recovery operations with exact `--parked <stamp>` and explicit `--repo <name>`
or `--repo .` args, followed by `--intent <record-dir-name> --space <space>`.
Every entry has `purge_operation`; only restorable entries
have `restore_operation`. Both use route `worktree` and exact argv args, never
a shell program. Optional `restore_command` and `purge_command` are safe human
display text. If rendering throws, the corresponding command is omitted and
`restore_command_error` or `purge_command_error` carries the reason while the
operation remains. Evidence-only entries have only the purge operation and its
command-or-error fields. These entries are neither warnings nor failures.
Doctor uses the same slug-scoped recovery repository candidate set described
above. A checkout counts as restored only when the owning repository's
Git worktree registration resolves to the canonical restore path and names the
exact `restore/bolt-<id8>_<slug>-<stamp>` branch (legacy:
`restore/bolt-<slug>-<stamp>`). `legacy` in this inventory leaves
commit-identity classification to restore. A moved checkout may not appear as
restored in the inventory, but purge still checks its Git registration.
Doctor and age-filtered purge use the same strict stamp parser; impossible
dates or times produce `age_days: null` in doctor's JSON and `unknown` in human
output rather than a normalized age.

Doctor inventories both namespaced and legacy attempts. Namespaced attempts
resolve their owning intent through the registry UUID suffix; legacy attempts
require the owner's exact `WORKTREE_DISCARDED` `Parked ref` provenance. Unknown
or ambiguous owners and unattributed legacy parks are omitted, never authorized
through the active intent. Each saved operation carries the owning intent's
record-directory name and space.

This is a deliberate departure from the strict audit-first invariant for stage transitions, motivated by the kill-9 / OS-crash window where neither the rollback emit nor `ERROR_LOGGED` can be guaranteed. The pattern is bounded to the events listed above. `STATE_FORKED` / `STATE_MERGED` (milestone 9) deliberately do NOT take this exception — see the previous section for the strict-first rationale (state writes are idempotent, so a failed write surfaces as recoverable drift instead of unrecoverable orphan state). `MERGE_DISPATCH_RETURNED` / `MERGE_DISPATCH_FALLBACK` are post-call emits (audit-of-result, not intent — strict-first) and don't take the exception. All other state-mutating commands stay strict-first per the section above.

`SWARM_SOURCE_MERGED` is post-result authority, not an audit-of-intent row. The landing runs with the person's own git: their hooks, filters and merge drivers run, and when the landed source differs from the reviewed worktree the row records the files under `Landed changes`, never cut however many (and `Driver merges` for paths a configured driver merged) while the merge returns one line for the person in `notices`, and every row names the files it settled by hand where it clashed under `Settled by hand` (`-` when none); when such a file landed as the Unit's version alone over a change the person made on main there, the landing's line says their change is gone, naming only those files, with the landing commit's `git show` and `git revert`; a row an earlier release wrote for a landing that changed more than 20 files names the first 20 under `Landed changes` and then `+N more`, and under a strict Guard Policy the batch check sends that batch back; a hook that refuses the commit returns `status: "commit-refused"` with the hook's own output and leaves the landing staged for the same merge to finish once the named problem is fixed. A squash landing that brings nothing the target does not already hold (a Unit already green on a loop-back replay) makes no commit and runs no hook: the landing's tree equals the target's, and the row's `Merge commit` is the commit the target was at. The row also names the listing the landing left (`Source Listing`), so the next landing and the stage's completion can tell an AI-DLC update from a change to source: when only AI-DLC's own files moved since then (the set `aidlcOwnedSourceKey` names, the same one Unit source accounting leaves out) or, from the second landing on, paths the `exclude` list now leaves out of the walk, and at the first landing when only AI-DLC's own files moved since the stage-entry baseline, nothing of the person's changed and nothing stops; a row without the field is compared by fingerprint as before. When the listing it names is not on this machine (AI-DLC's own ignored copy, which a fresh clone or a teammate's machine does not have) and the fingerprints differ, the next landing and the stage's completion carry on under every Guard Policy, say the stage-start record's one line, and record it once as `CHANGE_ACCEPTED` at the `swarm-batch` checkpoint (completion's row with `Current: (not checked)`, so a file Git ignores that moves before the approval records nothing more); a listing that is here and does not read back is compared by fingerprint as before. The next batch's prepare under `strict` reads what the landing left on such a machine from the row's `Merge commit` instead, so its plan is asked about again only when the person's own files moved since. With the walking skeleton, the first landing reads the skeleton's files as the person approved them at its own checkpoint (`afterApprovedSkeleton`), never as a change of theirs, while the link it records still opens at the stage-entry baseline. If the Git merge commit lands but this row cannot be appended, the tool preserves the worktree and returns `[merge-succeeded:<sha>]` with a non-retryable remedy. Rerunning would merge source twice and is forbidden; restart the stage attempt, or use `AIDLC_SKIP_SOURCE_FRESHNESS=1` only after explicit human approval. If the row did land and only later cleanup failed, rerunning the same `aidlc-worktree merge` detects that authority and performs cleanup only; it never reapplies source or emits a second authority row.

### Authority invariants

Two rules govern every artifact the engine reads as authorization: Plan Approval
challenges, responses and receipts, reviewer receipts, gate and Unit lifecycle
receipts, and the active-directive marker.

**A query never writes, and a guard never deletes evidence.** `next`, the Stop
hook's `next` probe, the `unit start` route check, `/aidlc --status`, `--doctor`
and `team-board` are queries. `next` publishes the directive it returns, and for
Plan Approval the question the person is asked, but never an answer: an answer
is recorded only from the person's reply, by the human-turn hook for an exact
pick or by the conductor's `log answer` for the choice it read. The one receipt the engine writes
is the skipped record when plan approval is off for the piece of work: a receipt
marked skipped, `[Answer]: Plan approval off`, and a `PLAN_APPROVAL_SKIPPED`
row, written when the build is handed over (by `next`, or by the `continue`
that delivers its last rules part). Its authority is the setting (which only the person, the scope, or the
machine switch sets), never an answer, and no reader takes it for one. It stands only
while plan approval is off and the questions file is still its record, or once that
plan's build has started (the receipt at `generation`); turned on before then, `next`
asks about that plan. The two engine
observers (the Stop probe and the route check) write nothing at all, and a typed barrier at the durable write
primitives makes an observer that reaches one fail loudly rather than corrupt
authority. A guard's only move is to refuse: it does not clear a receipt, a
challenge, or a marker to express a refusal. Only an explicit human decision
(Request Changes) withdraws a recorded decision, and only the owning tool retires
one.

**Authority binds to content and attempt, never to issuance identity or event
order.** A receipt is valid when its target, its content fingerprint, and its
stage attempt match the live state. It does not matter which directive presented
the question, how many times that directive was re-issued, what revision the
marker was on, or which audit shard was written first. Two counter-examples this
chapter used to describe, both removed: rotating an authority epoch when a
directive was re-issued, so re-asking the engine what to do invalidated an
approval nobody had changed; and clearing the Plan Approval runtime directory
from a publication path, so a query destroyed the evidence it came to read.

A field the engine ignores when comparing state is a deliberate classification,
not an oversight: see the cache-layer projection the active directive binds to,
and the contributor question in
[`11-contributing.md`](11-contributing.md#authority-policy).

**Continuation route hints are authenticated.** Every `load-steering` or
`run-stage` marker that stores `steering_payload` also records
`steering_payload_receipt`, the payload's MAC under the local key. When
`continue` matches no current part, a stateful workflow routes from its state
file as a fresh `next` would, regardless of the stored hint; on Copilot that
answer publishes under the attempt the adapter claimed as `continue`. A
stateless run replays the stored scope, stage, and single-run flag only when
that recorded receipt verifies. Edited route fields or a legacy marker without
the receipt supply no trusted route. With no state file and no verified route,
an error directive says the receipt matched no current part and the stored
route could not be verified, and asks for a fresh
`next --scope <scope> --stage <stage>` with `--single` if it was a single run.

### Guard admission and recovery asks

A refusal handled by shared guard admission returns a typed contract: the code,
the blocked action, the invariant it protects, one sentence for the human, and
the remedies that are executable from the current lifecycle
state (`in-progress`, `awaiting-approval`, `revising`, `completed`, `pending`,
`skipped`; for a team Unit, the Unit's own gate status). Every remedy carries a
closed `op` from `GUARD_REMEDY_OPS` in `aidlc-lib.ts` (`present-approval-gate`,
`present-findings-at-gate`, `request-review`, `start-recovery-review`, `apply-repairs-then-request`,
`record-verdict`, `retry-pending`, `request-changes`, `finish-revision`, `redo-jump`,
`restore-or-jump`, `restart-stage`, `redo-unit-step`, `reopen-unit-step`,
`review-advisory-gate`, `change-scope`, `restore-scope`, `abort-bolt`, `record-unit-completion`,
`finish-unit-step`, `dispatch-pipeline-links`, `produce-stage-output`, `ask-stage-questions`,
`repair-questions-file`, `repair-source-boundary`, `reconfirm-summary`, `lower-fence`). Routing decisions compare `op` and never the
remedy sentence; the directive contract refuses an unknown `op`. These refusals
are the conductor's own step: a missing pipeline handoff
(`PIPELINE_EVIDENCE_MISSING`) offers `dispatch-pipeline-links`, whose action is
the refusal's own sentence naming the links (at an open gate they are recorded
first, then `next` shows the gate again; when the refused step was the person's
approval, the same approval runs again, so they are not asked twice); a stage
reported before its outputs or its code exist (`REQUIRED_ARTIFACTS_MISSING`,
`REQUIRED_SOURCE_WORK_MISSING`) offers `produce-stage-output`, the refusal's own
sentence, which ends with the same report again (for missing code, the second
report puts the approval question to the person with where AI-DLC looked); an output saved before the
person's current summary confirmation (`SUMMARY_ARTIFACT_UNAUTHORIZED`, under strict, or with no recorded
write under any policy) while no review covers the outputs as they are, none is under way and none is out
of date offers `produce-stage-output` too, the
refusal's own sentence naming every such output, and only a repeat asks the person; a stage whose outputs came
before the person was asked its questions (`SUMMARY_QUESTIONS_MISSING`, as a parallel wave's builders
leave it) offers `ask-stage-questions`: ask the person the stage's questions through its question flow, in
the questions file it names, confirm their summary with them, then save each document again (when the
same refusal comes back, `reconfirm-summary` puts this to the person as "Answer its questions"); a
questions file that was read but breaks the summary format (`SUMMARY_FILE_INVALID`, such as a later round
written as a `##` section of its own after the summary) offers `repair-questions-file` before
`reconfirm-summary`: move the round into `## Q<n>` sections, rewrite and blank the summary, then run the
refused command again (a file that cannot be read
at all stays `SUMMARY_FILE_UNREADABLE`); the
source changed after its
review (`SOURCE_REVIEW_STALE`, the source still readable) offers the one
`start-recovery-review`, as a changed output does, and that remedy names its
exact request; a revision reported done before its review (`REVIEW_EVIDENCE_MISSING`
while the stage revises) offers the review it is missing (`request-review`,
`start-recovery-review`, or the repairs before the reviewer's next pass), then the
same report again; and a review pass the cap refuses with nobody having asked for it
(`REVIEW_BUDGET_EXHAUSTED`) offers `present-findings-at-gate` before
`present-approval-gate`, the same gate with its findings (on a stage this work
runs with no review, the gate alone, since no review ran), or, part way through a
Unit's step in a walk one Unit at a time, `finish-unit-step` (the Unit's step
finished with the review it has, then `next`) before the same finish and the
redo put to the person; and the review freeze's refusal of a write to a
document whose review is final (`REVIEW_FREEZE_ACTIVE`), when no turn of the
person's since the last decision stands behind it (one only answers used counts
as theirs), offers `present-findings-at-gate` first: leave the document, quote
the change at the next approval gate or Unit checkpoint, then `next`. `lower-fence`
is the one remedy a refusal adds LAST, and only when the refusal is a fence
holding. It is a `command` choice: its `operation` is
`{kind: "lower-fence", fence}` and its `command` is the setter, so the way past
a fence is offered beside the thing that stopped the person, and picking it is
enough for the conductor to carry it out.

**One Unit's step in a unit-major walk.** Solo unit-major Construction (the
default for new source-producing work) takes one Unit through every per-unit
stage while Current Stage stays on the first, so a later stage's checkbox reads
pending while a Unit works on it. A restart there would be a forward jump that
marks the earlier stages skipped for every Unit, and a jump's `STAGE_JUMPED`
starts a new attempt for every Unit's finished steps from its target on. A refusal at a block
stage in such a walk (not team-owned) is about the Unit it names, or else the
recorded `Active Unit` when its `Unit Stage` is that stage. In the `pending`
state it offers `redo-unit-step`, an `external-work` remedy with no operation
that continues with `/aidlc` and does that Unit's step again while the other
Units keep their finished work, reviews, Plan Approvals and checkpoint
approvals, but only when two things hold. The step must be the one the walk is
on: the recorded `Active Unit` and `Unit Stage`, when present, must name it. And
redoing it must be able to clear the refusal: no review in flight, review budget
left, and the one stale-review recovery not used once a review exists. It resets
no attempt, so a refusal about the review attempt itself gets no redo. A later
block stage then offers `reopen-unit-step` for that same Unit instead: a
`command` remedy whose operation `{kind: "reopen-unit", stage, unit}` renders
`aidlc engine jump reopen --target <stage> --units <unit>`. Once the person
picks it, it writes the Unit-scoped `GATE_REJECTED` a Unit checkpoint's Request
Changes writes, a new attempt for that Unit and stage only, and every other Unit
keeps its finished work. A stage restart is never offered there, because it
either lands back on the same step or jumps and starts every Unit's finished
work over. When this work allows no review at all (a review budget of 0), a new
attempt clears nothing, so nothing is offered and a repeated refusal reaches the
terminal ask, where the person decides. Prose recovery guidance names the same
reopen, or, with no Unit on record, asks the person which Unit does the step
again with `/aidlc --stage <stage> --unit <name>`.
The first block stage still offers `restart-stage`, which is no forward jump,
with its cost. A refusal that names a Unit, at a block stage in progress or at its
open gate, offers `request-changes` for that Unit's step only, unless that Unit's step
on the stage is still open (in progress, set aside or paused): carrying it out runs `next --stage <stage> --unit <unit>
--change`, the reopen with the person's words as the change, the same step the
recorded pick (`answer --checkpoint guard-recovery`) names, and every other Unit
keeps its finished work (`requestChangesUnit`). The stage-wide resets offered in
other states (`request-changes` for a refusal that names no Unit or for a Unit whose
step is still open, `redo-jump`, `restore-or-jump`) say in their action that
they throw away every Unit's finished work and that each Unit then redoes it and
needs its approvals again. Outside such a walk, in solo work, the remedies offer a
stage restart only where it is no forward jump, that is for a stage not after
Current Stage in the direction `jump resolve` gives (`jumpDirection`); a stage
graph that cannot be read keeps the restart. After Current Stage, a `pending`
per-unit stage offers `reopen-unit-step` for the Unit the
refusal names when the work allows a review. When the refusal is that its
questions were never asked (`SUMMARY_QUESTIONS_MISSING`), that reopen carries
`via: "redo"` (`--via redo`), so the step comes back to be redone from scratch
and its documents are not offered for keeping, which could not clear the
refusal. Anything else there (no Unit named,
no review allowed, a `skipped` stage, which no walk routes) offers nothing, so
the person is asked how to go on. Team-owned work keeps its remedies.

The setter the agent runs applies the person's typed switch to the piece of
work selected by the message or the chat's session.
A picked `lower-fence` choice is carried out by the conductor running the
setter, which the person's reply on record authorizes.
Memory-held strict refuses first (and withholds the remedy), and unattended
runs cannot lower through this path.
Without a person's turn on record, CLI setters refuse lowering except for an
already-set no-op or the fixture/harness-launch presence bypass; no saved switch
is consumed by a setter.

The runtime-integrity check refuses recognized direct and indirect tool-call
routes to hooks and their records, including paths, environment assignments,
inline and wrapper scripts, aliases, shell functions, and written content.
A route is a concrete import, require, or execution of a hook module; a
script, comment, string, or document that merely names one is not.
This is defense in depth: hooks and tool calls run as the same user, so the
harness's permission model and the person's review of what the agent runs
remain the outer boundary.
No in-repo check can provide stronger provenance on today's harnesses.

**Operations and interaction.** Emitted remedies carry `interaction`, an
`action` that instructs the conductor, `requiresHuman`, and `executableNow`; a
remedy put to the person also carries a `label` and `description` in their
words (`GUARD_REMEDY_WORDING` in `aidlc-lib.ts`). The first time a refusal has
an executable `external-work` remedy, the ask is the conductor's own work
(`agent_work: true`, only those remedies, never published): it carries out the
first that applies without asking, and the turn does not end on it (the Stop
hook hands the work back if the conductor stops). A `request-review` or
`start-recovery-review` names its exact request command, then the reviewer dispatched as a subagent to write the `reviewFile` it
returns (never the conductor itself), and the `recordVerdict` it returns, as `record-verdict`
names its own command, so a conductor with no reviewer protocol in the chat can still take it.
When the same refusal comes back, or there
is none, the person is asked with the other executable remedies only. The
conductor offers them by label and description, waits for the human's
selection, and follows the selected interaction:

| `interaction` | Contract after selection |
|---|---|
| `command` | Execute the exact returned `command`, rendered from its structured `operation`. Every operation (the resets, `lower-fence`'s setter, `reopen-unit`, `review-advisory` and `record-unit-completion`) requires human selection, so its `requiresHuman` is true; selection is sufficient to attempt the command. |
| `human-input` | Present the action's follow-up and end the turn. Request Changes needs a separate answer to "What should change?": the conductor records the remedy it read, and the person's next reply, what should change, is recorded once more. A Scope remedy needs the human's concrete Scope. |
| `external-work` | Perform the described work through its existing protocol and tools. Selection needs no additional feedback turn, but it does not prove that the work succeeded or supply missing arguments. |

`aidlc-guard-operation.ts` defines six operations:
`{kind: "restart-stage", stage}`, `{kind: "abort-bolt", unit, slug}`,
`{kind: "lower-fence", fence}`, `{kind: "reopen-unit", stage, unit, via?: "redo"}`
(one Unit's step starts again, or over with `via: "redo"`, above), `{kind: "review-advisory"}`, and
`{kind: "record-unit-completion", stage, unit}`. `review-advisory` renders
`aidlc engine config set review advisory` and is offered beside
`apply-repairs-then-request` as `review-advisory-gate`: when the person wants to
decide now instead of another review pass, this work's reviews go advisory, so
the reviewer's NOT-READY is final and its open findings go to the approval gate.
`record-unit-completion` renders
`aidlc engine state unit complete --stage <stage> --unit <unit>` and is offered,
first, when a team Unit's gate is refused `UNIT_COMPLETION_MISSING` while its
work is open: the Unit's artifacts are on disk and only the receipt is missing.
`unit complete` then records the receipt without an earlier `unit start`, but
only once the person picked that remedy on the active ask for the same stage and
Unit, and it still refuses when a required artifact is missing.
In a solo unit-major walk, a refusal with no review pass left about a Unit part
way through its step (the recorded `Active Unit`, `Unit Stage` that stage, and
`Unit State` in-progress) offers that Unit's own ways on first, in every state:
`record-unit-completion`, which finishes the step with the review it has (its
open findings go to the person when that Unit's work comes up for approval), and
`reopen-unit-step`. No gate can open before that step is done, so
present-approval-gate is not offered there, and on an approved stage
`restore-or-jump` follows them.
The `lower-fence` operation renders the setter, the command its remedy
carries; `PreToolUse` admits the same exact shape, and the setter still requires
a person's turn on record.

A stage restart first resolves its destination. Where Code Generation is the
step on record it returns the exact `jump execute` continuation; elsewhere
its `next --stage` makes the jump itself and returns the step it lands on.
During unapproved Code Generation, that
continuation (native, or `bun <harness-dir>/tools/aidlc-jump.ts execute ...` in a
source install) is admitted only for the current recovery ask's recorded human
selection. Its target and Scope must match the selected operation and current
state; its `redo` or `backward` direction is checked against the effective plan.
In a checkout that claimed a team Unit, the restart of one of that Unit's stages
returns the Unit's own
`jump reopen --target <stage> --stages <list> --units <unit> --scope <scope>`
instead, or for the Unit's own step (the one its walk is on, or with every step
done its last) the same reopen with `--via redo` before `--scope`, the solo
walk's redo of a Unit's step; either is admitted the same way when the ask names
the claimed Unit and the list is exactly that stage and the per-Unit stages
after it, and a `--via change` in its place is not.
Forward moves, extra arguments, shell wrappers, and additional work do not
receive this exception. The reset produces no Plan Approval receipt.
On Copilot, claiming the selected `next --stage` command temporarily requires
rehydration. Its post-tool settlement preserves the consumed choice only for
the matching claim, unchanged state, and exact successful restart instruction.
The returned jump remains blocked until that delivery completes; unrelated
prints or changed state cannot inherit the choice.
Restart renders `aidlc engine orchestrate next --stage <stage>` in a native
install; abort renders `aidlc engine bolt abort --name <unit> --slug <slug>
--reason 'stale review recovery exhausted' --discard`. Source installs use
`bun <harness-dir>/tools/aidlc-orchestrate.ts` or
`bun <harness-dir>/tools/aidlc-bolt.ts` with the same arguments. These are
templates for documentation: emitted commands contain concrete targets and no
unresolved placeholders.

**While a recovery ask is open.** The Plan Approval hook never refuses the
answer to the engine's own question. While a published guard-recovery ask is the
active directive and the person has picked a remedy, it admits that remedy's
exact `operation` command, or the engine route that carries out that answer, for
the ask's own stage, Unit, and project (no other `--project-dir`, `--intent`, or
`--space`), each in its protocol phase (`GUARD_REMEDY_ANSWER_ROUTES` in
`aidlc-lib.ts`). On the pick: `--result revised` for finish-revision, `--result
awaiting-approval` for present-approval-gate, `log review` for the review
remedies, and the summary prompt (`log decision --checkpoint
summary-confirmation`) for reconfirm-summary. After the person answers the
follow-up: `orchestrate report --result rejected` with their words for Request
Changes, and `log answer --checkpoint summary-confirmation` for their
confirmation. A Scope remedy opens no route: the person types `/aidlc --scope
<scope>`, which runs through `next`. Neither does `redo-unit-step`: `next`
routes the Unit's step again. With Construction checkpoints on, a Unit's
checkpoint is its gate and the stage cannot be reported for approval until
every checkpoint is approved, so present-approval-gate names `next` there,
which shows that Unit's checkpoint again with the findings. `reopen-unit-step`
and `review-advisory-gate` are `command` remedies: once picked, their exact
command is admitted.
Before the person picks, the offer alone admits nothing. When the picked remedy's
work happens while the question is open (`apply-repairs-then-request` and
`finish-revision` on the pick, `reconfirm-summary` once the person confirmed),
writes inside the ask's own code-generation record folder go through; a Request Changes revision happens
after the reject, under the engine's next directive. Every route keeps its own
checks (a reject still re-checks the person's words); source writes wait, with a
refusal that says the question is open and that `next` shows it again.

For `PreToolUse` admission, the `lower-fence` operation models the fence setter
as `aidlc engine config set guard.<fence> off` in a native install and
`bun <harness-dir>/tools/aidlc-utility.ts config-change --guard.<fence> off` in a
source install, because the native `config` route is a dispatcher translation
onto `aidlc-utility.ts`. The `lower-fence` remedy carries the same shape as
its `command`.

The conductor must obtain human consent before aborting a Bolt. This
conductor-prose-obtained consent remains the abort trust boundary. The Plan
Approval hook's exact abort and fence-switch exceptions preserve source/native
trusted-tool parity; they do not themselves authenticate consent. The fence
setter still refuses lowering except for a no-op or the fixture/harness-launch
presence bypass; only the person's typed prompt makes the human-turn hook
apply the switch. A mistaken abort with the unchanged `--discard` argv now parks
available files and review evidence rather than irretrievably deleting them.
With a restorable descriptor, the
returned `restore_operation` selects the exact saved slug, stamp, and repository,
then appends `--intent <record-dir-name> --space <space>` to bind recovery to the
owning intent in a separate checkout, not the aborted lifecycle or its review
authority. On a human restore request, invoke its `worktree` route through
`{{INVOKE}} engine worktree <args...>` with each listed arg exactly as argv,
never joined into a shell command. `restore_hint` is optional human display text
only; rendering failure omits it and supplies `restore_hint_error` without
removing the operation or restoration offer. Evidence-only attempts retain
their descriptor but omit the restore operation, hint, hint error, and
exclusions; doctor offers purge only. A mechanical selection receipt remains a candidate for later
hardening; recoverable discard does not change command admission.

Directive validation requires an exact rendering of the operation, including
all arguments, and checks its remedy and target: restart matches the ask's stage
and `restart-stage`, `redo-jump`, or `restore-or-jump`; abort matches the ask's
Unit and `abort-bolt`, with its concrete slug carried by the operation. Wrappers, added
flags, redirections, and trailing commands are not valid remedy commands.
The conductor must not reconstruct commands from prose or invent missing
arguments. Returned orchestrator directives follow the ordinary directive loop
in both native and source mode. The operation module defines and renders these
operations; the existing owning tools still enforce lifecycle admission and
evidence. Recognizing a recovery command never grants Plan Approval, records a
review verdict, or supplies human feedback.

**One predicate per guard, shared.** The chain of guards for a lifecycle action
is listed once (`admitStageAction` in `aidlc-state.ts`) and called by both the
enforcing handler and the router: `report` and `next` run it on the same state
snapshot before spawning the state tool, so the router and the tool cannot
disagree about a refusal. The attempt as a guard sees it (budget, the single
recovery slot, the pending review, and whether summary, review, and source
evidence still cover the current bytes) is built in one place,
`guardAttemptState`, from the shared attempt reducer.

Review requests and terminal verdicts share `admitReviewSummary` in
`aidlc-log.ts`. Both use the Unit's resolved gate and pending-request state
when constructing a refusal. Both resolve Change Control at a governed
checkpoint and record any relaxed acceptance once, returning its human notice;
an invalid policy value or failed acceptance write prevents the review action.
If a verdict fails after acceptance was recorded, its JSON error carries
`change_notices` and includes those lines in the error text. The human receives
the persisted acceptance notice on that failure; a later retry does not repeat it.
A revising stage or Unit can re-confirm a withdrawn summary through its normal
question flow. The recovery ask offers that interaction as well as a redo;
valid re-confirmation can finish an unchanged pending review without another
rejection or a new stage attempt.

**One rule for first occurrence, at both sites.** A refusal renders as a
guard-recovery `ask` the first time it happens. Its question is one line in the
person's words, naming the stage (and the Unit) as they know it: "Functional
Design for alpha can't go ahead as things stand: which way would you like to go
on?", with "still" when the same state repeats; the options carry the detail
and the reason codes stay in the ask's fields. The router emits it as the
directive; an enforcing tool prints the human sentence and then the same ask as
the last line of its refusal, which the router parses back into the directive it
would have emitted itself. The review-freeze hook, whose output the tool shows
the person, prints the human sentence and `Next:` with the `next` command
instead, and leaves the ask in its refusal record: the next `next` asks it once,
after any open gate or engine question, while the step is still open and
unapproved, the same reset boundary holds, and the check would still refuse; a
read-only probe reads it without taking it. The `.aidlc-engine/guard-refusals/` record beside the other
gitignored runtime files counts repetitions of one guard state (stage, Unit,
lifecycle state, attempt fields, the latest session/workflow/jump/rejection
boundary, and the resource fingerprints); it carries no authority, and an
observer reads it without writing. A refusal with no executable remedy is still a
question: a terminal ask with an empty remedy list that names the situation, and
past the repetition cap the guard-state signature for escalation. The tool's own
message is on its `detail` for the conductor, never in the question. This shared
guard-refusal path emits asks. An ordinary tool failure without that typed ask
must be surfaced with its actual error; it is not a recovery directive or a
successful operation. The refusal streak counts these guard states, not every
tool failure.

**The human's selection survives the re-ask.** An engine-published guard-recovery
ask is stored as an active-directive marker (`kind: "ask"`,
`ask_type: "guard-recovery"`); a tool-printed ask alone does not publish one, and neither does the review-freeze hook's ask when `next` asks it, so the person's own words from the request that led to the refusal still carry their Request Changes.
The marker carries `remedies`, the offered `op`, `label` (when shown), `action`,
`operation` (when present), and `interaction` entries in display order. The human-turn hook records that the
person replied (`delivery: consumed`, `selection_sha256` over their words,
`selected_op: null`); the conductor reads the reply and records the remedy they
picked with `answer --checkpoint guard-recovery --details '<the op of the remedy>'`
(`recordGuardRecoveryChoice`), which sets `selected_op`. It passes the stable
`op`, never the action text, which can hold backtick-wrapped commands a shell
would run. Command and
external-work picks become `guard_recovery_response.status: ready` immediately,
without a feedback hash. A Request Changes pick whose reply already said what to
change (`--details 'request-changes: <what>'`) is ready with that reply as the
feedback; other human-input picks remain `awaiting-feedback` until the person's
next reply supplies `feedback_sha256` and changes the status to `ready`. A next
reply that is exactly a different remedy is a new pick instead: it replaces the
selection and is not taken as feedback; the same remedy again changes nothing. A
reply with no recorded pick authorizes no remedy.
For `lower-fence`, the selection is ready at once (a `command` interaction):
the conductor runs the setter. A command the person types themselves is
recorded whole by the human-turn hook, and the agent runs the setter for it
once, with any validated companion intent settings.
A recorded pick authorizes only until the next human response; a later prompt
before the picked remedy runs withdraws the pick so the conductor reads the new
reply, while an identical re-recorded response is idempotent.

A repeated `next` preserves that response only when the state, gate, and ordered
remedy `op`, `label`, `action`, structured `operation`, and `interaction` still match.
A changed target or interaction therefore cannot inherit the old selection.
The Stop hook releases the turn on the ask. `reject` is allowed only
after `selected_op` records `request-changes` and the recovery record is
`ready`. The rejection then keeps the person's words from their messages (their
replies since the last decision and since the stage started, except one an
answer on record already names unless it is the latest, or the one message
the agent names with `--message <id>`) as its `Feedback`, and the agent's
`--feedback` or `--reason` text, when it says something else, as `Conductor
Summary`; no match between the two is required. The selection and feedback digests remain
the hook's record that the person replied. A selection alone is refused with
"ask what should change". Legacy consumed responses without `selected_op` are
refused rather than treated as authorization.

After upgrading from a runtime whose recovery marker stored only `op` and
`action`, an in-flight ask is reissued once to obtain the structured operation
and interaction. Repeat the selection and any requested feedback; an older
selection is not treated as authority for the new contract.

The ask names the blocked target, so it may carry a Unit; the reject
names the gate the report path allows, which is `--unit <name>` under Unit
Ownership: team and the stage alone under solo ownership (where `--unit` is
refused). The binding follows
that same rule: team compares stage and Unit, solo compares the stage. The
gate's "Request Changes" choice is matched tolerant of case, an option prefix,
quotes, and trailing punctuation, and one `(Recommended)` label decorator is
accepted inside or outside those quotes and punctuation. The Approve, Request
Changes, and Accept as-is labels each accept one trailing `(Recommended)`
decorator, case-insensitively; Approve and Accept as-is are otherwise matched
exactly apart from surrounding whitespace. For the engine's Plan Approval
question the conductor reads the person's reply and records their choice with
`answer --checkpoint plan-approval --details "Approve Plan"` (or `Request
Changes`, `I'll edit the files`, `Review the plan`), which needs a reply kept on
the open question since it was shown. The legacy Kiro IDE
path's `answer --checkpoint plan-approval --details` still requires
`Approve Plan` or `Request Changes`.


### Forbidden patterns

Don't emit audit events from LLM prose. The following anti-patterns are the reason this refactor exists:

- `bun .claude/tools/aidlc-audit.ts append WORKFLOW_STARTED ...` as a step in SKILL.md — replaced by the tool emitting it internally
- `**Event**: STAGE_COMPLETED` markdown block written by a stage file — events only come from `appendAuditEntry` in a tool or hook
- Freeform `## Artifact Update` sections written by hooks — replaced by canonical `ARTIFACT_CREATED` / `ARTIFACT_UPDATED`
- `cat >> <record>/audit/<host>-<clone>.md` (or a Write/Edit of a shard) from stage prose: the state-transition and plan-approval guards refuse any write into `<record>/audit/` from the model's tools; free-form notes go through `aidlc engine audit append-raw`

The public CLI enforces the sharpest slice of this mechanically: `append` / `append-batch` refuse the authority-bearing receipts the engine's guards read as authorization evidence (the `CLI_PROTECTED_EVENT_TYPES` set in `aidlc-audit.ts`, which names each event with the tool that owns it: gate, question, plan-approval and review receipts, Unit and Bolt lifecycle, audit and state fork/merge, worktree lifecycle, document and commit provenance, and setting and guard-policy provenance), every field name must match a strict printable single-line label grammar (and `Event` remains reserved), values have line terminators escaped, and `append-raw` refuses taxonomy event lines (with or without a leading `-` bullet), an `**Event**:` line with no value, or line-breaking headings; `findAllEvents`, `exactAuditField`, the stage-graph rebuild trigger and the committed walking-skeleton reader take an `**Event**:` value from its own line only. The structured renderer exclusively owns `Timestamp` and `Event`, so every block it writes contains exactly one of each; free-form `append-raw` blocks sit outside that guarantee (they carry the emitter's `**Timestamp**:` line, no `**Event**:` line, and a verbatim body). `Timestamp` remains accepted by generic `--field` parsing for compatibility, but a supplied value is intentionally ignored; park/unpark and other owning tools do not pass it. Historical shards are not rewritten: block-aware readers need no migration, while flat readers must split on `---` and use the first emitter-owned timestamp in each block or deduplicate older duplicate timestamp fields. Owning tools and hooks emit through the library import (`appendAuditEntry`), which the floor does not touch. Test fixtures that simulate owning emitters set `AIDLC_ALLOW_DIRECT_AUDIT_EVENTS=1`.

The drift test at `tests/integration/t48-audit-event-emitters.test.ts` catches drift between this chapter's tables and the code: every event in the tables must have a matching canonical emission in a declared emitter file, including rows built for `appendAuditEntries`, and every emission call site in the codebase must appear in the tables. The test also guards against deleted events being resurrected and against pairing invariants (e.g., `handleApprove` must emit both `GATE_APPROVED` and `STAGE_COMPLETED`), and checks the counts the taxonomy section states (the event and category totals, and the Swarm paragraph's) against its tables.

---

## Same-commit rule

When you change state-machine behavior, update both the code and this chapter in the **same commit**. The rule catches itself via the drift test, but the cost of fixing drift after the fact (chasing down who owns which event across three files) is much higher than updating one table.

Specifically:
- Adding an event → add to `VALID_EVENT_TYPES` in `aidlc-audit.ts`, add the emitter, add to the appropriate table above.
- Deleting an event → remove from `VALID_EVENT_TYPES`, remove emitter, remove the row here, grep the codebase for any stale prose or tests.
- Renaming an emitter file → update the Emitter column in every table row that points at it.
- Adding an input to a fingerprint, an epoch, or a receipt identity → name the human-visible change that input detects, in the table row here and in the Authority Policy checklist in [`11-contributing.md`](11-contributing.md#authority-policy). An input no human action changes does not belong in an identity.

---

## Known limitations

- **Multi-project sessions.** Claude Code doesn't fire a hook on `cd` within a session, so if a user runs `/aidlc` in project A and then `cd`s to project B, the session hooks won't re-fire against B's audit.md. Session events may not perfectly reflect every workspace switch. This is a Claude Code limitation, not an AI-DLC design flaw.

---

## Related reference

- [Orchestrator](03-orchestrator.md) — how `/aidlc --status`, session check, and the resume path consume state-machine signals.
- [Stage Protocol](04-stage-protocol.md) — the stage-level behavioral contract, including the approval-gate UX that drives `[?]` / `[R]` transitions.
- [Hooks and Tools](06-hooks-and-tools.md) — hook lifecycle, CLI tool reference, and the audit-event catalog.
- [Testing](09-testing.md) — how the drift test works and when to run it.

## Stage result validity projection

A completed checkbox records execution history. It does not prove that the
result still matches the runtime artifact instances captured at completion.
Execution state and result validity are therefore separate concepts.

Each main-workflow `STAGE_COMPLETED` event may carry a schema-3 `Validation
Basis`. Runtime resolution remains concrete and instance-aware: the active Bolt
DAG expands per-unit artifacts, `produces_kinds` filters unit kinds, and the
artifact-vocabulary filename mapping resolves collision-safe names such as
`build-test-results` -> `test-results.md`.

The audit receipt remains compact because the current projection is stage-level,
not Unit-level. For each receipt-recorded canonical artifact it records the producer,
required flag, instance/present counts, a structure hash over resolved
path/unit/kind tuples, and a content hash over the corresponding file states.

Before normal `next` routing, the orchestrator recomputes each tracked basis.
A mismatch projects the completed stage as `stale`. Downstream propagation uses
artifact inputs actually recorded by completed consumers, not every possible
static optional `consumes` declaration. A missing optional input therefore
creates no edge; if it later appears, the consumer's own aggregate basis changes
and becomes stale.

The basis is captured when `STAGE_COMPLETED` is reported. It does not prove
which bytes the stage read while executing. "Observed dependency" means an
input recorded in the completion receipt; changes before capture become the
baseline, while later changes can be detected.

Schema-2 and earlier receipts remain untracked until normal re-completion.
Schema 2 cannot distinguish its former zero-instance resolution from the
stage-level zero-Unit resolution, so treating it as advisory avoids reporting
unchanged in-flight workflows as stale after an upgrade.

`requires_stage` is not treated as an invalidation edge because the current v2
schema uses it for both semantic dependency and ordering. An explicit edge kind
would be required before it can safely participate in validity propagation.

The projection remains read-only and advisory. `next` keeps its normal
directive kind and adds a machine-readable `stage_validity` field for stale,
revalidation, or unavailable results. `/aidlc --status` says the same
out-of-date line as `next`; untracked-only histories are not shown.
The warning names the earliest affected stage and the words to redo it (the
same move as `/aidlc --stage <earliest-affected-stage>`), but this release does
not enforce it. Schema-1, receipt-less, and capture-failed
histories remain untracked/fail-open until a normal re-completion writes schema
2. The scope is AI-DLC Markdown artifact validity;
source-code, Git-tree, CI, deployment, and external-system validity require
separate ownership and observation contracts.

Receipt lookup starts at the latest `WORKFLOW_STARTED` event in the selected
intent audit. Historical ledgers from releases that supported forced re-init
may contain a new boundary from a forced re-init in those releases; completions
before that boundary read as untracked and fail open until their stages
complete again.

Artifact resolution follows the approved workflow plan for per-Unit stages.
When Units Generation is skipped, including express and recomposed zero-Unit
plans, validity resolves one stage-level artifact instance under
`<record>/construction/<stage>/` and does not inspect a Bolt DAG or stale
per-Unit directories. Units Generation that already completed is the
exception: a later scope change or recompose that skips it keeps its Units, so
per-Unit stages keep resolving per Unit (#1401). Work whose cursor is already
past a Units Generation that never ran (a scope change into a scope that runs
it, or a jump over it) has no Units either, and resolves stage-level the same
way until a jump back runs Units Generation. When Units Generation executes, normal Bolt DAG expansion
and the legacy no-DAG directory fallback remain unchanged. Missing or ambiguous
plan state makes receipt capture or inspection unavailable with a non-blocking
warning rather than reporting false drift.
