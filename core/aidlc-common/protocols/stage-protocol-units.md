# Units Protocol Module

Load this module when a directive's `protocol_modules` names `units`: every
Construction step of work with Units, and every `invoke-swarm`. It holds the
per-Unit walk, the autonomy choice, and team-owned Units.
Work without Units (no Units Generation in the plan) and an isolated run build
one zero-Unit target, so their steps never name it. The Construction module
(`stage-protocol-construction.md`) still routes every Construction step first.

### Unit and skeleton checkpoints

With checkpoints enabled, skeleton-on runs the **first DAG Unit through every
applicable per-unit stage, including Code Generation, before later Units**,
even when the surrounding iteration choice is stage-major. Plan that Unit as
the smallest working integrated slice. A first design-stage review is not a
shipped walking skeleton. Unit-major remains serial and never invokes swarm;
stage-major with explicit `Construction Execution: swarm` can fan out eligible
Code Generation work after the skeleton checkpoint is approved, under either
gated or autonomous approval policy. Follow the emitted Units: an inline Unit
already approved at its checkpoint must not be built again by a later swarm.

### Autonomy choice

For checkpoint workflows, **only `offer_autonomy: true` triggers the automatic
choice**. Skeleton-off offers it at Construction entry. Skeleton-on offers it
after the real skeleton checkpoint, unless an on-demand choice is already
recorded. Render the question using the harness's normal question binding:

```question
prompt: "How should I continue building the remaining work?"
header: Autonomy
multiSelect: false
options:
  - label: Continue automatically
    description: Continue through ordinary completion checkpoints; still ask for plans, enabled summaries, verification command selection, and failures.
  - label: Review each checkpoint
    description: Wait for your approval at each ordinary completion checkpoint.
```

Map **Continue automatically** to `autonomous` and **Review each checkpoint** to
`gated`. Record the explicit answer only with
`{{INVOKE}} engine bolt set-autonomy --mode autonomous --message <id>` (the
message they chose it in) or `--mode gated`, never with `log decision` or
`log answer` first, then re-run `next`.
Escalation requires a fresh human turn; revocation to `gated` does not.

Explicit on-demand requests remain valid at any point during Construction.
Never infer a grant from silence or repeat the offer after a choice is known.
An autonomous grant waives ordinary completion questions consistently across
iteration choices, while per-Unit Plan Approval, enabled pre-generation summary
confirmation, verification command selection, skeleton approval, and failures
still require the human. Grouped Plan Approval below changes the presentation
only; every Unit still needs its own valid receipt.

For a legacy workflow without the checkpoint field, retain the first
Construction-stage review; under unit-major its late stage approvals are one
human question (`directive.approve_together`).
Skeleton-on may offer the legacy ladder after that first-stage review if no
choice exists; skeleton-off keeps its on-demand path. Describe that older review
as a first-stage approval, never as proof of a working integrated skeleton.

### Per-Unit iteration

**Engine-driven per-unit iteration.** The orchestration engine now drives the per-Unit loop for the inline per-Unit stages (the design stages functional-design, nfr-requirements, nfr-design and infrastructure-design, and code-review) the same way it always has for code-generation: on a `next` that lands on an in-flight per-Unit stage (off the swarm path), the engine emits ONE `run-stage` directive per Unit, in Bolt build order, carrying the resolved Unit name in `directive.unit` and its artifact paths. The engine substitutes the next unsettled Unit on each `next`. For a stage-major or legacy stage gate, the stage's per-Unit gate is **suppressed** (`gate: false`) on every not-yet-settled Unit, and the stage's real gate is presented exactly once, on the re-entry after the LAST Unit settles, so a single stage-level approval covers all Units and cannot be reached until every Unit is built (the same "per-Unit gate suppressed, single gate replaces it" rule, now applied across all five per-Unit stages, and enforced deterministically: `report --result approved` on a not-yet-completed per-Unit stage is refused while any Unit is unsettled). A workflow with no units-generation dependency artifact on disk degrades to one single-iteration directive (unchanged behaviour). When the artifact exists, the engine validates the compiled `bolt_dag` against it and recomputes the unit batches on the spot if the cache is missing or stale, so the per-unit loop never silently shrinks to an outdated unit set; an artifact whose units block does not parse is surfaced as an error instead.

**Unit lifecycle receipts.** On a per-Unit body directive without `directive.wave`, `directive.questions_only`, `construction_checkpoint`, or `construction_policy.completion_only`, bracket the Unit's work with the receipt verbs: `{{INVOKE}} engine state unit start --stage <slug> --unit <name>` before the body, and `... unit complete --stage <slug> --unit <name>` after the Unit's artifacts are written (complete verifies that every required artifact is a regular file on disk and refuses directories or missing paths, and refuses while the Unit's review request is open with no verdict, unless the person has spoken since the last question or picked the receipt on a recovery ask; the receipt is the completion signal, artifacts are the evidence it checks). Pass the exact `directive.stage` + `directive.unit` pair emitted by the engine: `unit start` re-runs the route as a read-only engine observation (it publishes no directive and writes no state, receipt, or approval evidence, and a durable write from that path fails loudly rather than silently) and refuses a DAG member whose dependencies or earlier same-batch Units are not settled. New Unit names use lowercase kebab-case; safe legacy single-segment names (including digit-leading names, uppercase letters, underscores, and dots) remain accepted by existing DAGs and autonomous swarms, which use a deterministic internal Bolt slug without changing the Unit identity. An autonomy grant does not disable these receipts when a backward jump routes an inline per-Unit stage; only a stage currently owned by the autonomous swarm refuses them. If the Unit must stop before completion (blocking question, failed dependency, session ending mid-Unit), record the checkpoint with single-line text: `... unit pause --stage <slug> --unit <name> --reason '<why>' --next-action '<the exact next step>'`. Every lifecycle row carries an exact stage-attempt `Run floor` (`<boundary-event>:<timestamp>#<ordinal>`); when equal second-precision boundaries in different audit shards are causally unordered, the engine uses a deterministic `AMBIGUOUS:<timestamp>#<digest>` floor that invalidates older receipts instead of trusting shard filename order. Receipt validity is decided by the attempt floor and the content bindings on the row, never by the order in which shards or rows were written. Once any receipt exists for a stage, every later attempt stays in receipt mode and requires a current-attempt `UNIT_COMPLETED` receipt per Unit. Artifact files alone no longer settle a Unit, so a stale, paused, reopened, or partially-written Unit can never be mistaken for done. A paused Unit routes FIRST and hard-stops the loop: the engine emits an `ask` naming the Unit, its recorded reason, and next action (`unit_state: paused`), and no other work may start until an explicit `... unit resume --stage <slug> --unit <name>`. `unit start` refuses while another Unit of the stage is open (one active Unit at a time; resume or complete it first). The one exception is a Unit the person set aside for another (a pause with `--set-aside-for <unit>`, which a unit-major reopen or pick-up names): follow the engine's route, which takes the Unit it was set aside for first, lets that Unit start even on the paused Unit's stage, and then asks to resume the set-aside Unit. When Construction checkpoints apply (`Construction Checkpoints: enabled` on solo work whose Construction includes a source-producing per-Unit stage), the receipt is required from the first Unit, so artifact files alone never settle one; without them, a workflow that never calls the verbs keeps artifact-driven coverage. When a Unit's files are written and its final review is recorded but its receipt is not, `next` names the receipt commands instead of repeating the stage body: run them, then `next`. Code Generation carries them in `unit_record_step` on the Unit's published directive so its Plan Approval authority is current; other stages print them. When the review is the record that is missing instead, `next` prints the review step this attempt is waiting for (the first request when none was asked for, the verdict when a request is waiting, or the next pass after the reviewer asked for repairs) on the same condition, rather than handing back the stage body with nothing said. That condition is that the files are this attempt's: it is the Unit's first attempt at the stage, or, for Code Generation, the build started on the plan approved in this attempt, every step is ticked with the files it names present, and the Unit's `source-manifest.json` reads, so a Unit reopened by a rejection and built again in full is asked for its review. With reviews off there is no review to record, so `next` prints the receipt commands on that same condition; otherwise, after a jump or a rejection, the stage body comes back. On a unit-major walk, a team-owned Unit's first question, answer, summary choice or review request waits for its `unit start`: until it is recorded, those commands refuse and name it.

**Per-unit batch waves.** A step that carries `directive.wave` runs by the wave module (`stage-protocol-wave.md`), which the engine names on it.

**Unit-major iteration.** New workflows default to `Construction Iteration:
unit-major`; preserve a recorded stage-major choice and do not rewrite existing
workflows. The engine walks every applicable per-unit stage for one Unit before
the next, including Code Generation. Each Unit's Plan Approval remains a human
stop, and unit-major never invokes swarm. Checkpoint-enabled solo work then
verifies and approves the Unit through `construction_checkpoint`; the late stage
gates carrying `completion_only: true` are bookkeeping. With checkpoints off, or
in a legacy workflow without the field, the stage approvals still due after the
last Unit are one human question (`directive.approve_together`, as the Stage
Protocol's approval gate describes). A directive may
name a later stage than `Current Stage`; always use `directive.stage` and
`directive.unit`, including in a conditional skip report
(`--stage "<directive.stage>" --unit "<directive.unit>"`), which covers that
Unit only; the other Units still get the stage. Lifecycle and review evidence
remain keyed to the current
workflow/jump/rejection attempt so later stage starts do not repeat approved work.

**Team-owned Unit Progress and gates (opt-in).** `Unit Ownership: team` is valid
only with unit-major. In that mode every `next` rewrites `## Unit Progress` from
the Unit DAG, artifact coverage, lifecycle/review receipts, and gate events.
The table is engine-owned projection only; a hand edit is overwritten and never
changes routing. Live git-native claims populate the `owner` cell.
`Unit Gate Rhythm: per-stage` is the default: after one `(stage, Unit)` settles,
the engine re-emits it with `gate: true` and `unit_gate: per-stage` before that
Unit advances. `unit-end` leaves every active per-unit work beat gate-false,
then emits one `unit_gate: unit-end` after the final active, unskipped per-unit
Construction stage. These gates replace the five late
end-of-grid gates, and Stage Progress checkboxes become derived from completed
Unit columns.

**Branch on `directive.unit_gate` before the ordinary `gate: true` branch.**
The body, any enabled summary checkpoint, lifecycle completion, and reviewer are already
settled; do not regenerate or re-review them. Take the learnings step only when `directive.protocol_modules` lists `learnings` (the module says when it asks), then the approval gate. In team-owned unit work, every non-gate
`aidlc-log.ts decision` / `answer` call also adds
`--unit "<directive.unit>"` so pending human decisions remain attempt- and
Unit-scoped. Every report call for this gate adds
`--unit "<directive.unit>"`: first `awaiting-approval`, then `approved
--user-input "Approve"` (with `--park` when they also asked to stop), or
`rejected --user-input "Request Changes"` and later `revised`. Rejection floors only that Unit's lifecycle/review receipts;
for `unit-end` it floors all stages in that Unit's chain. Re-run `next` after
each accepted report. When Unit Ownership is absent or `solo`, follow the checkpoint or legacy
policy above. The team-owned `unit_gate` path keeps its own approval rhythm and
is not converted into solo checkpoints.

**Pinned Unit merge-back.** When the scoped Unit is complete, `next` offers to
publish it (`{{INVOKE}} unit publish <unit> --commit`); publication CAS-updates the
claim ref but does not integrate it. On unscoped main, `{{INVOKE}} unit pin <unit>`
(a review choice of that offer, or the person's own command), then
in the same turn present the returned pinned OID + evidence summary as one merge
gate, as its `merge_gate` says. Write the person's reply, as they typed it, to
`aidlc/.aidlc-engine/request-text/gate-<unit>.txt` with your file tool, not a shell, and
record it with the command it names for their choice (`{{INVOKE}} unit gate <unit>
--decision <approve|reject> --request-file aidlc/.aidlc-engine/request-text/gate-<unit>.txt`).
On approval, the gate's `land` names `{{INVOKE}} unit land
<unit> --target <branch>`, run in the same turn with no further question; it
owns the transaction: pinned git content first with main-owned metadata retained,
then one Unit-row fold under the intent lock, then audit/finalization. A moved
claim ref requires re-pin, and an unavailable registry makes gate/land fail
closed. If the exact attempt is released only after the git step landed, inspect
the merge and continue explicitly with `{{INVOKE}} unit land <unit>
--accept-released-attempt --user-input '<human acknowledgment>'`; a successor
claim is never accepted. Source conflicts abort before state folding. For
crash recovery the same command accepts `--step git|state|audit`; each step is
idempotent and `{{INVOKE}} unit merge-status <unit>` reports the local journal.
The answer counts when a typed human turn follows the pin. The transaction
lands with strategy `merge` into the pin's integration branch, so the reviewed
pinned OID remains a direct parent; that is not a choice for the person, and the
team's merge default holds for every other merge.
The candidate may transport one claim-bound new audit shard containing that
team's own attempt-keyed lifecycle, team-gate, and reviewer receipts. These are
team assertions rechecked against artifacts/fingerprints and judged at the main
merge gate. `HUMAN_TURN`, `MERGE_DISPATCH_*`, `UNIT_MERGED`, unit-merge gates,
foreign Unit receipts, sibling Unit record paths, and additional shards are
never transportable.
Merge-gate rows are accepted only from the unscoped main checkout's audit shard
and must match that exact OID and generation; the main-shard `HUMAN_TURN` after
the pin is the chronological human-presence proof and intentionally carries no
transaction fields.
