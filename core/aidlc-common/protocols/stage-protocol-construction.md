# Construction Protocol Module

The verified Unit checkpoint policy applies to solo workflows with a real Unit
DAG and an included stage that produces workspace source. Design-only scopes
and scopes without Units keep their existing stage approval flow; they do not
need to invent a source manifest or a working skeleton to continue.

Load this module on the first Construction-phase directive of the session and on every `invoke-swarm`; use only the harness subsection that matches the active harness. Work with Units, a checkpoint, the Build-and-Test loop-back, and a wave each run by their own module (`stage-protocol-units.md`, `stage-protocol-checkpoint.md`, `stage-protocol-loopback.md`, `stage-protocol-wave.md`), which the engine names on the steps that take them.

**Applicability and compatibility.** New source-producing solo Unit workflows
record `Construction Checkpoints: enabled`, `Construction Iteration: unit-major`, and
`Construction Execution: serial`. Checkpoints
apply to solo work with a real, non-empty Unit DAG. Team-owned `unit_gate`
directives keep their own approval policy; zero-Unit and isolated runs do not
acquire a Unit, skeleton, or swarm ceremony. Existing workflows without the
checkpoint field retain their first-stage approval; under unit-major their late
stage approvals come as one question (`directive.approve_together`).
Preserve an explicit iteration choice; never migrate state by editing it in
prose. Follow the metadata on the current directive.

### Construction directive routing

Before ordinary body, questions, reviewer, learnings, or `gate: true` handling,
load this module and apply these branches in order:

An open stage gate with `gate_only: true` follows the Stage Protocol's
open-gate re-entry before completion-only bookkeeping below. Its body and
review are settled, not permission to approve the gate automatically. Preserve
the team `unit_gate` and settled-swarm policies when those fields are present.

A `unit_record_step` names the records still owed for the emitted Unit's
already-written work. Follow those exact commands and the steps they return,
then `next`; do not repeat the stage body, its ordinary questions or review,
or its completion gate. Say any `plan_approval.notice` before following the step.
Plan Approval still
applies: the engine sends this step only after routing the Unit's plan through
its approval check. A pending or changed plan gets that plan's step instead.

1. **`directive.unit_gate`** uses the existing team-owned gate procedure in the
   units module (`stage-protocol-units.md`).
2. **`directive.swarm_checkpoint`** uses the swarm module's **Batch checkpoint**
   procedure before ordinary body or settled-swarm handling. Approve or reject
   the completed batch, then `next`; never approve the whole stage for a batch.
3. **`directive.construction_checkpoint`** uses the checkpoint module
   (`stage-protocol-checkpoint.md`). The Unit body has already run; do not regenerate it or report the
   whole Code Generation stage complete for this Unit. A checkpoint carrying
   `rereview` re-checks the Unit's changed code or documents first, as
   described there.
4. **`directive.construction_policy.completion_only === true`** closes the stage
   after its Units were approved. In a solo unit-major walk a bare `next`
   records these gates itself once the last Unit is approved and returns the
   next real step, so this directive comes only where it cannot (a change
   notice to say, team-owned Units, a swarm's settle). It must also carry
   `human_completion_required: false`. Skip the body, questions, reviewer, and
   learnings prompt, and say nothing about this step. Report
   `awaiting-approval`, then `approved`, for the emitted `directive.stage`,
   both without `--user-input`, and re-run `next`. If the
   metadata contradicts itself or a report refuses, explain the error and stop;
   do not manufacture approval or retry generation.
5. **`directive.construction_policy.offer_autonomy === true`** uses the units module's
   **Autonomy choice** before doing the next stage body. Record the real answer and
   re-run `next` to obtain the policy that now applies.
6. **Other Construction work** first resolves `gate: "unresolved"` through the
   harness stance-classification binding, reports it, and obtains a new `next`
   before any body work. Otherwise it follows the emitted Unit, wave, or stage body
   and its required questions, any enabled summary confirmation, Plan Approval,
   reviews, verification, and receipts. Summary confirmation applies only when
   `directive.ceremony.summary_confirmation === "on"`. At completion, the policy's
   `human_completion_required` selects whether the routine completion gate
   needs a human. When false, skip the learnings question and routine approval
   question, report `awaiting-approval` and `approved` without `--user-input`,
   then `next`. This never waives an enabled summary stop, an enabled Plan
   Approval, or verification command selection.
   An unfinished per-Unit iteration still completes its Unit receipt and calls
   `next`, without reporting the whole stage. When the policy is absent, use
   the legacy gate rules. All verification and tool failures stop the flow.

`construction_policy` carries `iteration` (`unit-major` or `stage-major`),
`execution` (`serial` or `swarm`), `autonomy` (`unset`, `gated`, or `autonomous`), `offer_autonomy`,
`human_completion_required`, and `completion_only`. These fields take precedence
over the generic interpretation of `gate: true`; they do not change body-level
human decisions. Preserve the existing isolated-run branch for `single: true`.

### Execution is separate from approval

New workflows default to `Construction Execution: serial`. Setting autonomy
never changes execution or iteration order. Swarm needs stage-major first,
then the execution setting; when the person asks for parallel Units, run both
setters as **Changing Construction policy** below describes:

```bash
{{INVOKE}} engine state set-construction-iteration stage-major --message <id>
{{INVOKE}} engine state set-construction-execution swarm --message <id>
```

with `<id>` the message they asked in. Swarm may use guided (`gated`) or automatic (`autonomous`) batch completion
approval. Unit-major remains serial and refuses a contradictory swarm setting;
select serial before changing back to unit-major. Legacy workflows without the
execution field retain their existing autonomy-based swarm routing. Team-owned
work retains its claim and Unit-gate policy. Always follow the engine's emitted
work rather than deriving batches or changing order from an autonomy answer.

### Changing Construction policy

Only one protected question may be open per session. Ask protected questions
one at a time and wait for the answer before anything else.

When the person asks in their own words to change `Construction Checkpoints`,
`Construction Execution`, or `Construction Iteration` ("turn checkpoints off",
"from here on, build one unit at a time", "run the Units in parallel"), do it
in that turn: run the typed setter with `--message <id>`, the message they
asked in, then say its `notice` line to them word for word. Do not ask them to
confirm it. For example:

```bash
{{INVOKE}} engine state set-construction-checkpoints disabled --message <id>
{{INVOKE}} engine state set-construction-iteration unit-major --message <id>
{{INVOKE}} engine state set-construction-execution swarm --message <id>
```

During Construction the setter makes the change on the message it names, and it
keeps that message's words with the change. It is never yours to make on your own: not to clear a refusal, not
because autonomy is on, not from another gate's answer. When a setter names a
setting that has to change first (parallel needs stage-major and checkpoints
on; one Unit at a time needs serial), run that setter first and say both lines.
When one message asks for Construction changes and automatic approval
together, run the Construction setters before `set-autonomy`. Several changes
in one message each get their own setter and their own line. A request at an
open gate with no approval in it leaves the gate open for their answer.

### Continuing automatically

**Continue automatically** is `autonomous`, **Review each checkpoint** is `gated`.
Explicit on-demand requests remain valid at any point during Construction. Record
the choice only with
`{{INVOKE}} engine bolt set-autonomy --mode autonomous --message <id>` (the
message they chose it in) or `--mode gated`, never with `log decision` or
`log answer` first, then re-run `next`. Never infer a grant from silence.
Escalation requires a fresh human turn; revocation to `gated` does not.
An autonomous grant waives ordinary completion questions; Plan Approval, enabled
summary confirmation, verification command selection, skeleton approval, and
failures still require the human.

### Halt-and-ask on failure

When Code Generation returns failure, **always halt and present the halt-and-ask prompt regardless of autonomy mode**. The Build-and-Test failure loop-back's rung 4 also halts when its bound is exhausted or no identifiable fix exists. Required Plan Approvals, summary confirmations, and verification command selection remain separate human stops.

- Solo Unit failure: halt immediately; on the swarm / worktree path emit `BOLT_FAILED` (with `--slug` for halt-and-ask correlation), present retry / skip / abort.
- Parallel batch partial failure: wait for all parallel Tasks to return, preserve successful Units' artifacts, emit `BOLT_FAILED` for the failed Unit with `Succeeded=[names]`, present `"Units [X, Y] succeeded, Unit [Z] failed with: [error]. Options: retry Z, skip Z, abort Construction."`
- Retry: re-run the failed Unit only inside the existing worktree.
- Skip: mark `[S]` in state with reason, proceed to next batch. Worktree at `<path>` is preserved.
- Abort: stop Construction; user can resume later. Worktree at `<path>` is preserved.

This ordinary Abort pauses Construction without discarding its checkout. When
a stale-review recovery command explicitly includes `--discard`, abort instead
parks the Bolt's tracked and non-ignored untracked files (or its remaining branch
tip when the checkout is gone) plus reviewed source refs, then removes the live
checkout and branch. Obtain the human's selection before executing the unchanged
returned command. When present, the returned `restore_operation` recovers the
parked work in an isolated restored checkout; restoring files does not resume
the aborted Bolt or revive its review authority. If only review evidence
remained, there are no saved working files to restore, so neither
`restore_operation` nor `restore_hint` is returned.

**After a successful discard.** Only after the `--discard` abort succeeds and
confirms the attempt was parked, and before starting the replacement attempt,
use the following SAY line. Fill `[reason]` from the returned `abort_reason` in plain
project terms. Use `On your go-ahead I` only when the human selected the remedy;
use `I` when no human remedy choice was involved (including an automatic
loop-back). Do not announce a saved snapshot if the abort failed or did not
park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because [reason], and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

When `restore_operation` is absent, omit the final offer: "If you want the previous attempt back, ask me to restore it." Do not invent a restore operation for an evidence-only attempt.

If the human later asks for that attempt back, use the saved abort result's
`restore_operation`: invoke its `worktree` route through
`{{INVOKE}} engine worktree <args...>`, passing each listed `args` element exactly
as a separate argv argument. Never join those arguments into a shell command or
rebuild a slug-only selection. `restore_hint` is human display text only, never
an execution input. If safe rendering fails (for example, an invalid harness
directory), the hint is omitted and `restore_hint_error` explains why; the
operation remains available and the restoration offer still applies.
After restoration succeeds, announce the returned restored path plainly:
**SAY:** "I restored the previous attempt at [returned restored path]."
This does not resume the old attempt or make its review current.

The orchestrator runs `{{INVOKE}} engine worktree info --slug <slug>` to obtain the worktree `<path>`, `<branch_name>`, and `intent_id8` deterministically before composing the halt-and-ask question. `info` validates the audited `Branch name` and `Worktree path` against the canonical Bolt identity for the selected intent and returns canonical values (`bolt-<id8>_<slug>` for new Bolts, legacy `bolt-<slug>` for pre-upgrade ones), so `path` and `branch_name` are validated display values, not free text from the audit. Interpolate them exactly as returned; never reconstruct the branch from the slug. On any non-zero exit, render the same Retry/Skip/Abort question below with the "Worktree at [path] on branch [branch_name]." clause replaced by a voice-contract translation — one plain sentence naming what could not be shown and why, then one naming the next step (for example "I couldn't confirm this Bolt's worktree from the audit record, so I'm not showing a path or branch. You can still choose Retry, Skip, or Abort below."); never quote a branch or path from the audit or build one from the slug yourself, and leave the refusal text in the tool result. See [Bolt identity](../../knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity) for the JSON and naming contract.

```question
prompt: "Bolt [Z] failed during code generation: [short error]. Worktree at [path] on branch [branch_name]. How would you like to proceed?"
header: Bolt Failure
multiSelect: false
options:
  - label: Retry
    description: Re-run Bolt [Z] in the existing worktree.
  - label: Skip
    description: Mark Bolt [Z] skipped; worktree preserved.
  - label: Abort
    description: Stop Construction; worktree preserved.
```

### Team Unit claims and Construction stage modes

**Team Unit claims and scoped checkouts.** When `next` emits
`ask_type: unit-claim`, present its claimable/claimed/waiting lists and run
`{{INVOKE}} unit claim <unit> --team '<label>'` for the selected Unit. The claim
uses the `claim/<intent-id8>/<unit>` ref as an atomic registry and writes a
gitignored checkout-local scope stamp. A stamped checkout executes only that
Unit's active per-unit Construction stages and gates; every lifecycle, review,
gate, and fork operation must name the stamped Unit and current attempt
generation. A terminal `notice` means main is acting as the fan-out dispatcher:
print it verbatim and stop. A team's hand-overs (sharing the plan, taking a
Unit, publishing it, reviewing a published one, pushing main after a land) come
as `ask_type: team-handover` questions with a command for each choice.
Scoped `next`, lifecycle, decision, review, and gate writes trust the locally
validated claim-time stamp and never require the network. Fork/release are
claim-sensitive boundaries: recheck the registry when reachable, refuse an
online stale attempt, and warn once plus proceed from the stamp when offline.

Each construction stage file (3.1–3.4) documents its execution modes (QUESTION-ONLY, ARTIFACT-ONLY, Full) and the step split points. See the individual stage files for details.

---

## Harness construction bindings

### Claude Code

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### Kiro CLI

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### Kiro IDE

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### Codex CLI

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### Cursor

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### opencode

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### GitHub Copilot

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### Antigravity

- **`gate: "unresolved"`** — the initial Construction route depends on the **walking-skeleton stance**, which no parser can derive from a team's free-form `## Walking Skeleton` practices prose. This is your knowledge-work, handed back to the engine. Do NOT run the stage body yet. Instead: read the `## Walking Skeleton` section (resolution order `aidlc/spaces/<space>/memory/org.md` → `team.md` → `project.md`; most-specific non-empty statement wins) and classify the stance — **"always"/"every greenfield feature"** → `on`; **"never"** → `off`; **"scope-dependent"/unspecified/empty** → `scope-dependent` (the engine then uses the active scope file's `skeleton:` field). Honour the `PRACTICES_OVERRIDE` judgement (a bolt-plan marker contradicting practices loses; practices wins: emit the override row first). Then `report --skeleton-stance <on|off|scope-dependent>`; the next `next` emits the resolved Construction directive; apply metadata routing before any body or gate. Follow its stage and Unit, including a skeleton-first Unit route, rather than assuming the previous stage is re-emitted. See the conductor persona for the full classification rules.

**Per-unit iteration (`directive.unit`).** After Construction metadata routing has excluded checkpoint and completion-only directives, when `directive.unit` is present, this `run-stage` is ONE iteration of a per-unit Construction stage (`for_each: unit-of-work`, covering the 3.1-3.4 design stages and code-generation). Run the question flow for THIS unit; only when `directive.ceremony.summary_confirmation === "on"`, apply the PRE-GENERATION SUMMARY STOP, passing `--unit "<directive.unit>"` to both checkpoint log commands. When summary confirmation is off, generate directly with no checkpoint or receipt. Then run the body and write its artifacts under `construction/<directive.unit>/<directive.stage>/`; only when `directive.reviewer` is present, follow stage-protocol-reviewer.md §12a for this unit only. The engine drives the loop: if `directive.gate` is **false** on a per-unit directive, re-run `next` after the receipt-backed artifact work (do NOT report-approve, do NOT present a gate); the engine hands you the next uncovered unit, and once every unit is built it re-emits this stage with `gate: true`. For a remaining per-unit stage gate, use `construction_policy.human_completion_required` to choose routine human completion or automatic reporting; only the legacy path without policy retains the single human stage gate, running the §13 ritual only when `directive.protocol_modules` lists `learnings`. Checkpoint and completion-only directives must already have branched before this body procedure. When present, review accounting and normal budgets are per Unit; an invalidated terminal receipt gets the same single bounded stale-receipt recovery for that Unit. If `directive.unit` is absent because there is no compiled Unit DAG, run one ordinary stage iteration with no Bolt or per-Unit ceremony. When unit-major construction iteration is recorded (`Construction Iteration: unit-major`), the engine may emit a `directive.stage` that names a LATER Construction stage (including code-generation, which the unit-major walk covers) than the state's Current Stage; always act on the directive's own `directive.stage` + `directive.unit`, never on Current Stage.

---

### Grouped Plan Approval

When several Units' plans are ready at once, the engine asks about them in one
question: `plan_approval.targets` carries each Unit's summary and plan path, and
the choices are **Approve all**, **Request Changes**, and **I'll edit the files**.
Show every Unit's summary lines under the question and end the turn. Read the
person's reply and record the choice they made, as for one plan:
`{{INVOKE}} engine log answer --stage code-generation --checkpoint plan-approval
--details "Approve Plan"` (or `'Request Changes: <what they asked>'`, or
`"I'll edit the files"`), with `--units "<unit>,<unit>"` to record a choice for
some Units, then the rest; then run `next`. "Approve all" approves every Unit.
For a change that names a Unit ("change billing: use Stripe"), record
`Request Changes: use Stripe` for that Unit and Approve Plan for the rest; for a
change that names no Unit, ask once which plan should change. An exact
"Approve all" or "I'll edit the files" is recorded for you; a bare Request
Changes still needs to know which plan. Every Unit still
gets its own approval record, bound to its own plan; grouping only changes how
the question is shown, and never approves a later batch.
