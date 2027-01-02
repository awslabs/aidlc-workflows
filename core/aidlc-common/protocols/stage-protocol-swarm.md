# Swarm Protocol Module

### Before initial protected prepare

Bolt directories and branches use the selected intent's `bolt-<id8>_<slug>`
identity, where `<id8>` is the same registry UUID suffix as Unit claims. This
isolates same-named Units across parallel intents. Use emitted paths and branch
names, not names reconstructed from Unit slugs. Creation without a registry
UUID refuses; adopt or re-create the intent before Construction. See
[Bolt identity](../../knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity)
for naming and provenance-gated completion of pre-upgrade legacy Bolts.

For protected Code Generation, the approved parent application source must be
committed and reproducible from the selected worktree base before initial
`prepare`. This applies to both legacy autonomous workflows and new checkpoint
workflows; neither autonomy nor relaxed Change Control exempts the source.
Uncommitted framework records are not themselves a reason to commit unrelated
files: the requirement concerns the approved application-source snapshot.

`prepare` performs a read-only preflight for every emitted Unit before creating
the first child worktree. If approved application source is uncommitted, surface
the actionable commit-and-retry error: no child was created by this refusal and
there is no orphan to discard. Ask the human to commit that approved source, or
perform the commit only when explicitly authorized. **Never commit automatically**
to satisfy prepare. Retry with the current Plan Approval evidence after the
source is committed; if the approved source changed, follow the source preflight
remedy. Plan content edits after approval follow Code Generation Step 3's
after-approval rules; a lowered fence permits continuation without reapproval.
The commit itself never supplies approval.

The skeleton-to-swarm transition includes this explicit commit step: after the
inline skeleton has passed its integrated check and human checkpoint approval,
commit the approved skeleton application source before preparing the parallel
batch. Do not omit it because the skeleton checkpoint or autonomy grant passed.

### Continuing a partially completed batch

On continuation, `next` may emit the batch's full or remaining Unit set. Once
the current checkpoint revision has a recorded native preparation, the engine
omits `resume_existing` and returns the prepared workers to this continuation
path. A narrower emitted set does not by itself request new plans or approval.

For a remaining Unit already prepared in the current attempt, verify its
existing approval in both the parent and its recorded worktree:

```bash
{{INVOKE}} engine testing-posture verify --unit "<unit>"
{{INVOKE}} engine testing-posture verify --unit "<unit>" --project-dir "<recorded worktree>"
```

When both checks return `execution_allowed: true` (exit 0), continue with the protected worker brief and preserved
worktree. Skip initial planning, Plan Approval, and `prepare` for that Unit, then
follow the worker/check/reviewer/finalize steps below. Retain the original group
manifest and receipts even when only one member remains. `ok: false` can coexist
with allowed continuation: it truthfully says the current content is not
approved and does not require a new approval stop when execution is allowed.
Use `reason` for the continuation message; `approval_reason` is the detailed
stale binding diagnosis, not a refusal to execute.
A directory's presence
alone is not approval; failed verification requires the named repair with the
existing work preserved. Units without an existing current preparation follow
the initial plan/approval/prepare procedure.

For postapproval plan, test instruction, or Testing Contract edits in the same
Unit and attempt, use Code Generation Step 3's after-approval rules. When the
fence is lowered, continue with the current tool-produced brief and preserve
the original approval evidence without relabelling the edits as approved.
The worker's effective plan-approval fence comes from its live verified parent
intent. Existing workers observe a lowering or raising on their next check;
do not use a copied worker setting to decide whether continuation is allowed.
Missing artifacts or malformed contract JSON require repair before execution,
not an automatic new approval ceremony.

A prior failure still uses the halt-and-ask Retry/Abort decision. Continuing the
same approved batch does not remove that human stop. An explicit batch checkpoint
Request Changes uses the revision procedure below instead.

### Resuming a reviewed batch after Request Changes

When the engine emits `resume_existing: true`, at least one pending Unit still
needs preparation or recovery for the current rejection revision. Verify the
parent's `execution_allowed` first. If the rejection retired the prior approval,
`plan_approval.units` lists each Unit with `status: "revise"` and the person's
checkpoint words as `feedback`: revise those plans and test instructions (add
the requested change as its own plan step), then run `next`, which asks for
fresh Plan Approval of the revised plans. If a current approval
or allowed postapproval continuation already exists for the same intent, Unit,
and attempt, retain its actual approval evidence when retrying interrupted
preparation: do not clear the answer or replace its receipt just to retry setup.
`execution_allowed: true` with `ok: false` permits continuation, not a claim
that the edited content was approved or that an older attempt can be revived.

Add `--resume-existing` to the ordinary `{{INVOKE}} engine swarm prepare` call
with the directive's batch number and exact Unit set. Already prepared members
are retained by the tool's idempotent path. The same flag covers these supported
worktree states:

- **The child still exists:** the tool validates and preserves its source and
  archives old framework metadata for the same rejection revision before
  re-establishing current execution evidence. Do not delete that worktree or
  substitute ordinary prepare to bypass a refusal.
- **Native source landing removed the child:** when durable landing evidence
  proves that Unit's previous source reached the parent, the tool can fork a
  fresh child from that already-landed parent source. It preserves the rejection
  revision and binds that revision's actual Plan Approval; it does not revive the old
  approval or pretend the original child survived.
- **A prepared revision child was explicitly discarded:** the native discard
  must follow that child's own creation and start. The tool correlates it with
  the earlier landing and current approval before recreating the worker.
  Directory absence or a discard of a different/older worker is insufficient.

After preparation succeeds, a later `next` continues those workers without
another Plan Approval, including when peers in the revision have already landed.

Successful native source landing may remove the child, so do not promise that
every post-merge worktree is preserved. Follow the emitted resume route and the
tool's recovery message. If source cannot be reconciled with the approved
starting point, explain the refusal and preserve the remaining work while the
human resolves it; never infer approval of a different source tree.

### A Unit that voids its one recovery receipt

If an autonomous Unit invalidates its one recovery receipt, halt before
`finalize`: do not put the Unit in `--claimed`, do not merge it, and present a
human Retry/Abort decision through the halt-and-ask seam. On Retry, return to
the main workspace, abort and park/discard the old Bolt, then rerun the current
`aidlc-swarm.ts prepare` step for that Unit with the original batch/base/repo
arguments. The fresh worktree and `BOLT_STARTED` boundary reset review
accounting without claiming convergence. Never synthesize `GATE_REJECTED`.
The discard parks tracked files and non-ignored untracked files (or the
remaining branch tip when the checkout is gone) plus reviewed source refs
before removing the live checkout and branch. When present, the returned
`restore_operation` recovers the parked work in a separate checkout without
reinstating the old review authority. If only review evidence remained, there
are no saved working files to restore, so neither `restore_operation` nor
`restore_hint` is returned.

### Retry after a native worker discard

When the reviewer-exhaustion procedure calls for Retry, use the native
abort/discard procedure for that Unit and then call `next`. Follow its current
preparation route: `--resume-existing` for an outstanding checkpoint revision,
ordinary `prepare` for an initial batch. Preserve current valid Plan Approval;
do not replace a group's receipts merely because one worker was discarded.

When the native discard records the worker's committed approved baseline, the
tool can restore that exact source and approval even if a peer has since landed
on the parent. Other running workers retain their source, receipts, and review
attempts. The replacement gets a new Bolt start for its new reviewer attempt.
Without that source binding, the normal committed-parent preflight still
applies and names the required repair. Do not infer approval from an older
creation or from a missing directory.

Load this module for every `invoke-swarm` directive and every `run-stage` with
`directive.swarm_settled === true`; use only the subsection for the active
harness.

**Iteration and approved Units.** Unit-major remains serial and never invokes
swarm. On stage-major with explicit `Construction Execution: swarm`, skeleton-on completes and
approves the first Unit's real integrated checkpoint before eligible Code
Generation batches fan out. Use exactly `directive.units`; inline Units already
approved at their checkpoints are excluded from later swarm work. Planning,
any enabled summary confirmation (the stage protocol's
`directive.ceremony.summary_confirmation === "on"` rule), and Plan Approval remain
required for each emitted Unit.
The engine asks one Plan Approval question for every Unit of the batch whose
plan is waiting (the Construction module's **Grouped Plan Approval**).

### Batch checkpoint

A `run-stage` with `swarm_checkpoint` is a completed batch waiting for its
completion decision before the next batch. Branch here before body, reviewer,
ordinary gate, or `swarm_settled` handling. The object carries `batch`, `units`,
`fingerprint`, `ready`, `approved`, `human_required`, and `errors`. Use the exact
batch number and comma-joined emitted Units; do not rebuild them or rerun their
reviews merely because the directive is `run-stage`.

Readiness requires every Unit's current native `SWARM_UNIT_CONVERGED` receipt
to carry `Command SHA-256` matching the intent's authorized Construction
Verification Command. The batch approval binds that digest too. Older receipts
without it, or a newly authorized command, require fresh native verification
before a batch not yet approved can be approved. A batch already approved keeps
its approval when the person approves a new command; the new command checks the
batches still to be approved. A batch that landed under an earlier command and
was not approved reports `checked_with_earlier_command: true`; its fresh check
runs by sending it back (below), which rebuilds it from its landed source, even
when its worktrees were removed.

```bash
{{INVOKE}} engine bolt swarm-checkpoint --action status --batch <N> --units "<comma-separated emitted Units>"
```

If `ready` is false, explain the named evidence errors and repair the missing
source landing, verification, or review through its owning procedure. Do not
invent verification or approval. Only after status reports `ready: true` may
guided/gated completion issue `swarm-checkpoint --action ask` and use the human
question-and-answer flow below; `ask` refuses an unready batch, with one
exception: when `changed_after_check` is true (under a strict Guard Policy, the
batch's files or outputs changed after it was checked) or
`checked_with_earlier_command` is true, and those are its only errors
(`send_back_only: true`), `ask` offers the person Request Changes only, so they can always send the batch back;
under automatic completion (`human_required: false`) too, issue `ask` for such a batch and wait for the person,
since `approve` refuses it. Under a relaxed or
off Guard Policy such a change is kept instead: the batch stays ready, and `ask`
and `approve` return the one line to tell the person in `notices`. Automatic
completion uses the recorded autonomous policy, needs no `ask`, and omits `--user-input`.

At a human batch checkpoint, take the section 13 learnings step only when
`directive.protocol_modules` lists `learnings`. With the module listed, it asks
only about a correction the person made for the batch's Units (the module says
when); persist only what they keep, then open the batch approval with `ask` below as a separate question and turn.
In automatic batches, a correction they made waits for the next human checkpoint or
final handoff, only when `directive.protocol_modules` lists `learnings`. When the
module is absent, keep no diary and ask no learning question; go straight to the
batch approval procedure when a human is required. Bookkeeping settlement never
repeats an already handled ritual.

After confirming `ready: true` and before presenting **Approve** / **Request Changes**,
bind the question to the current batch fingerprint and per-Unit `Command SHA-256`
set. The command finds the session it runs in by itself, so pass no session and
never look one up:

```bash
{{INVOKE}} engine bolt swarm-checkpoint --action ask --batch <N> --units "<Units>"
```

Then present the choices and wait for the human. Show "Verified with
`<full command>` (exit 0). Approve this completed batch?" using the complete
recorded command, never abbreviated. Copy the canonical `command` from the
verification-command tool output into a code span whose delimiter preserves any
backticks. The human's reply to this checkpoint question, in this chat or a new one,
authorizes the action you read from it: approve, or reject with what they asked
to change (their words are kept with the record; add `--reason` when you want to
say more). When their reply only picked Request Changes, ask what should change
before you record it. A reply typed in a new chat is kept for the question while it is the
newest question asked; run the approve or reject command there, with no session,
and never ask it again. A reply to a different question does not count. When they approved and asked for a change, approve, then make the change
and say in one line what you changed. When they said what they want for a review
finding, add its flag to `approve` as at a stage's gate (the Approve step of
`stage-protocol.md` Part 0): `--fix-finding`, `--accept-finding`,
`--reject-finding` or `--reopen-finding`, once per finding; one they did not name
is left open. Add `--reject-finding '<review-artifact>#R-NN=<their reason>'` to
`reject` for each one they rejected. The response is one-shot and
bound to this batch, exact Unit set, current fingerprint, and per-Unit command
digest set. Re-running swarm `finalize` withdraws every open checkpoint question
and captured checkpoint response for this intent, in any session. After fresh
verification and source landing, obtain a new directive, confirm `ready: true`,
and ask again; a reply captured before `finalize` cannot approve the new evidence.
A human Request Changes always requires this ready question-and-answer flow,
even under autonomous policy.

```bash
# Only after a real human Approve:
{{INVOKE}} engine bolt swarm-checkpoint --action approve --batch <N> --units "<Units>" --user-input 'Approve'
# Only when human_required is false:
{{INVOKE}} engine bolt swarm-checkpoint --action approve --batch <N> --units "<Units>"
# Only after a real human Request Changes:
{{INVOKE}} engine bolt swarm-checkpoint --action reject --batch <N> --units "<Units>" --user-input 'Request Changes' --reason '<human feedback>'
```

Re-run `next` after batch approval or rejection. Approval advances batch routing,
not the whole Code Generation stage. A changed fingerprint or refused action
requires current evidence and another directive, not a fabricated user answer.
Plan Approval remains mandatory for every Unit regardless of how batch completion
is approved; grouped Plan Approval changes only the presentation.

**Settled-swarm re-entry.** `swarm_settled: true` is a re-entry over completed
Unit bodies and review receipts. First apply the Construction module's metadata
routing. A `swarm_checkpoint` uses the Batch checkpoint procedure above; a
`construction_checkpoint` uses Unit checkpoint actions; a
`construction_policy.completion_only` directive skips body, questions, reviewer,
and learnings, and reports `awaiting-approval` then `approved` without
`--user-input`, then `next`. For an ordinary settle, do not dispatch builders or
reviewers again: use `human_completion_required` for the remaining completion
presentation. A false value skips routine human completion/learnings questions
and reports without invented user input. An absent policy retains the legacy
approval procedure: run the stage-level learnings ritual only when
`directive.protocol_modules` lists `learnings`, then the approval gate, and
report the human's result. This rule applies equally after session resume.

**A check stopped at its limit.** `check` and `finalize` stop the Construction
Verification Command after 30 minutes. A result whose `detail` says the command
was stopped before it finished is no verdict on the Unit's code: run the same
`check` or `finalize` again with `--timeout-ms <milliseconds>` set to a limit the
command finishes within (`3600000` is an hour), and pass that limit to this
batch's later `check` and `finalize` calls too.

**Post-finalize source landing.** After every `finalize` call, before `next` or
the human gate, run `bun {{HARNESS_DIR}}/tools/aidlc-worktree.ts merge --slug
<that converged result row's bolt_slug> --target <that row's landing_branch>
--strategy squash` for each result row whose status is `converged` and which is
absent from `merge_failures`. `landing_branch` is the branch prepare found
checked out in that repo's main checkout, where the Units land whatever base
they forked from; a row without it lands on the branch checked out there. The merge
recovers the creating repository from a unique durable source authority; its
intent remains the selected workflow intent. Pass `--intent`/`--space` only
when they name the session's active workflow; swarm refuses a mismatch before
mutation or audit emission. The merge consumes the immutable `Source Commit`,
lands it with the person's own git (their hooks, filters and merge drivers run,
as for any commit they make), and emits `SWARM_SOURCE_MERGED`; modern
convergence does not advance the batch until that row exists.

The person's git may change what lands. A hook that reformats files, a filter,
or a merge driver is theirs: the landing keeps its result, the row records the
reviewed commit, the landed commit and the files that differ (`Landed changes`,
`Driver merges`), and the merge returns one line per difference in `notices`
(for example "Your pre-commit hook changed 3 files while landing Unit
auth-mfa: ..."). Say each line once and carry on; never refuse, undo or ask
about it, under any Guard Policy. A hook that refuses the commit returns
`status: "commit-refused"` with the hook's own `output`, the `staged` paths and
a `next` step, and leaves the main checkout exactly as git left it, with the
landing staged. Say in one line that the person's hook refused the landing of
that Unit and why, in the `output` field's words. Fix what it named in the
staged landing (edit the file and `git add` it in the main checkout, or pass
`--message` for a commit-message rule) and run the same merge again: it
finishes the staged landing and records the fix under `Landed changes`. If you
cannot fix it, stop, leave the checkout as git left it, and say what `staged`
lists.

A landing that clashes with a Unit landed before it returns `status:
"conflict"` with the files git could not merge (`conflict_files`) and a `next`
step, and leaves the landing staged in the main checkout. Combine both sides in
each of them so each Unit keeps what its approved plan asked for, never dropping
one Unit's side; while the batch is out they are the main checkout's only files
you can write. Then `git add` them (`git rm` one that stays deleted) and run the
same merge again: it finishes the landing and returns one
notice naming the files combined; say it once. If the two plans want different
things there, stop and say which files clash and how the merge's `next` says
to drop the landing; run it only when the person asks. A landing
git did not start because files it changes hold changes not committed in the
main checkout (an AI-DLC update to `.gitignore` the person has not committed,
say) names them and the step: say it in one line, commit those changes only on
the person's word, then run the same merge again.

Any other non-zero result before `[merge-succeeded:<sha>]` preserves the
worktree and names its own step: follow it and run the same merge again,
without rerunning `finalize`; when it names none, stop and say it in one line,
with the checkout as it is. If the message carries
`[merge-succeeded:<sha>]` and `SWARM_SOURCE_MERGED` exists, the reviewed source
is already authoritative and only cleanup failed; rerun the same merge, which
performs cleanup-only reconciliation without reapplying source or duplicating
authority. If the marker exists but `SWARM_SOURCE_MERGED` does not (the record
could not be written after the landing), do not retry the merge: preserve the
worktree and follow the named stage-restart or explicit human-approved bypass
remedy.

Cleanup also refuses if the Bolt branch is checked out at a foreign worktree
path, preserving its branch and retained/parked refs. Surface the owner path;
do not treat another intent's same-named Unit as cleanup for this batch.

**Recoverable abort/discard.** In every harness's recovery path below, aborting
and discarding the old Bolt means park/discard: snapshot tracked and non-ignored
untracked files (or keep the remaining branch tip when the checkout is gone) and
park reviewed source refs before removing the live checkout and branch. The
conductor must obtain the human's selection and execute the returned recovery
command unchanged. When present, the returned `restore_operation` recovers
parked work in an isolated `.aidlc/restored/bolt-<id8>_<slug>-<stamp>` checkout on
`restore/bolt-<id8>_<slug>-<stamp>`, never overwriting a new live Bolt. Its saved
args select the exact slug, stamp, and repository, then append
`--intent <record-dir-name> --space <space>` so later execution cannot drift to
another active intent. If only review evidence remained, there are no saved
working files to restore, so neither `restore_operation` nor `restore_hint` is
returned. Namespaced and legacy restores both require the selected intent's
exact `WORKTREE_DISCARDED` `Parked ref` and stamp provenance; legacy restores
retain their legacy name. Restored artifacts and receipts are not
current-attempt evidence; retry still requires a fresh `prepare` and review
boundary as described below.

### 12b. Autonomous Code Generation Plan Contract

An `invoke-swarm` directive for `code-generation` changes where generation
runs, not whether planning and Plan Approval happen. Before `aidlc-swarm.ts
prepare`:

For a session continuing an already prepared partial batch, first apply this
module's **Continuing a partially completed batch** rule. Valid remaining
workers keep their original plans and approvals and proceed to the protected
brief in step 4; do not reset their questions or run initial preparation again.

After initial approval, plan, test instruction, and Testing Contract edits for
the same intent, Unit, and attempt follow Code Generation Step 3's after-approval
rules: under a lowered `plan-approval` fence the build continues with the edited
files; with the fence on, `next` asks the person again. Other code moving never
asks again. This also applies to approved members of a group; it does not change
initial approval, source reproducibility, new-attempt approval, or completion
gates. Missing artifacts or malformed contract JSON must be repaired before
execution; `next` names the repair.

1. While `directive.plan_approval.status` is `plan`, write Code Generation Part 1
   in the main workspace for each Unit it lists: the plan (with its `## Summary`),
   the embedded `## Testing Contract`, and the test instructions, acting on each
   entry's `status`, `note`, and `feedback` as Code Generation Step 3 describes.
   Then run `next`. Do not write questions files or fingerprints: the engine asks.
2. When every listed plan is ready, `next` returns ONE `plan-approval` ask for all
   the Units still waiting (see the construction module's **Grouped Plan Approval**). Show it, end the
   turn, and run `next` after the person answers. Units the person approved are
   done; Units they sent back return in `plan_approval.units` with their words.
   Do not fork worktrees or dispatch implementation workers during planning.
3. Call `prepare` only when `next` returns this `invoke-swarm` with
   `plan_approval.status: "approved"`. Before
   initial protected prepare, the approved parent application source must be
   committed and reproducible, including an inline
   skeleton's source before a later parallel batch. This module's
   **Before initial protected prepare** rule applies to legacy autonomy and new
   checkpoints alike: preflight the whole batch before creating any child, and
   never commit automatically. On swarm Code Generation, `prepare` verifies the
   plan, test instructions, embedded contract, answer, target-bound fingerprint,
   current stage attempt, planned source, and human-owned receipt before
   creating any worktree. If memory Testing Posture, scope, test strategy, or
   project type inputs changed, refresh the current contract and instructions
   as needed and apply the same after-approval rules: a lowered fence permits
   continuation without reapproval. Re-running `next` for the same intent,
   units, and attempt does not reopen approval.
4. Every worker brief starts with the output of
   `bun {{HARNESS_DIR}}/tools/aidlc-testing-posture.ts brief --unit <unit>`,
   verbatim and unedited. That output begins with exactly:

   ```text
   AIDLC-UNIT: <unit>
   AIDLC-TESTING-CONTRACT: <contract_sha256 from that unit's current plan>
   ```

   and carries the current plan using the approval-content projection
   (every line before a terminal `## Review` appendix and none of that appendix,
   task markers reset to `[ ]`, spacing normalized; a replayed plan may still
   carry an appendix from a review recorded under the earlier protocol) and the
   current `unit-test-instructions.md` byte for byte. Do not write either
   marker line yourself and never read the plan file into a brief: the
   fingerprint excludes the appendix, so its bytes are not work to execute.
   With its fence on, the plan-approval guard refuses a handoff that quotes them.
   Use the tool-produced brief for current approval or permitted postapproval
   continuation; do not substitute a fabricated approval. Any further context
   for the worker follows the command's output; the worker reads and ticks its own
   progress in the plan file inside its worktree. The worker must produce the unit's
   `source-manifest.json` in the record folder its brief names,
   listing every application-source path it creates, modifies, or deletes,
   before the in-Bolt review. Because a Bolt is the single selected repository,
   these paths are worktree-relative and omit `repo` even when the parent intent
   records multiple repositories. The Testing Contract in the current brief is
   authoritative: workers do not re-resolve memory, and retries use the current
   tool-produced brief. With its fence on, the plan-approval guard rejects a
   delegated worker whose marker is missing, stale, or different from the plan.
   Headless worker harnesses that cannot run the hook still remain protected
   by `prepare` and this mandatory
   brief contract.

Only after all four obligations are satisfied does the ordinary swarm
prepare/fan-out/check/review/finalize loop run.

### Claude Code

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out per `AIDLC_USE_SWARM`:** unset / not `"1"` → the floor — issue N parallel `Task` calls in one assistant message, one per unit, each implementing its unit in its worktree until the project's convergence check passes; `="1"` → author an inline Dynamic Workflow (`Workflow({script, args})`, batch in `args`) whose JS owns the per-unit `pipeline` and the iteration cap. If `="1"` but the Workflow tool is unavailable, **loud-degrade to the floor** and pass `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged (the real check passed and no protected file was tampered; under a relaxed or off Guard Policy a changed protected file is kept and its one line comes back in `change_notices`, so tell the person that line); non-zero = not yet, and you judge retry-vs-escalate (knowledge). (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (a unit you wrongly claim is refused — the lying-conductor guard) and serialised-merges the genuine passes. For any unit you did NOT claim, attribute *why* it gave up via `--reasons` (your knowledge call — `unsatisfiable` when it is fundamentally unbuildable, `budget-exhausted` when the ultracode token ceiling stopped it; an unlisted declined unit defaults to `cap-exhausted`); the tool records your attribution faithfully but never lets it override a claimed-but-red unit's `error` verdict. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → it returns a failure envelope (a unit unsatisfiable, claimed-but-red, tampered, or a merge failed) — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure" — failure always halts and asks regardless of autonomy mode). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation. The swarm never escapes the conductor — the referee owns the verdict + merge + audit, you own the fan-out + retry decision. *(Optional: a human may type `/goal` at the autonomy grant to run-until-a-condition keyed off the referee's transcript output — never as the convergence judge, which stays `finalize`'s exit code.)*

**Waiting for builders in the background:** when Claude Code's answer to a unit's `Task` in step (2) gives that builder's `agentId`, issue the rest of the batch first, then run `{{INVOKE}} engine orchestrate wait --stage <directive.stage> --for artifacts --agent-id <that agentId>` for each builder (on a step that names no stage, use the slug of the workflow's Current Stage) before that unit's `check`. Run it at once and keep running it in the same turn while it answers `waiting`, rather than ending the turn for Claude Code's notices, unless a notice says that builder finished or stopped: a chat left idle past its prompt cache's lifetime (five minutes by default with API or cloud billing) loses that cache, and the next step then writes the whole conversation to it again. A builder you continued by sending it a message, as a retry after a failed `check` may be, keeps its earlier finish on record, so for that work wait for Claude Code's notice instead of passing its id. When the person writes while a builder of the batch is still unchecked, stop waiting, re-run `next` first and follow the step it prints together with what they asked; a builder already started keeps its unit: wait on it again while it runs, or go on to its `check` once it finished, rather than starting another.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow the reviewer contract (stage-protocol-reviewer.md §12a): record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, dispatch the reviewer against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not dispatch the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### Kiro CLI

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via the `subagent` tool**: delegate every unit in the batch in ONE delegation (whole batches are fine — concurrency is the harness's queueing concern), one parallel task per unit targeting `aidlc-developer-agent`, each implementing its unit in its worktree until the project's convergence check passes. On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists) — if it is set, say so out loud and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged; non-zero = not yet, and you judge retry-vs-escalate. (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (the lying-conductor guard) and serialised-merges the genuine passes. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure"). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation; do NOT re-run `prepare` for it. The swarm never escapes the conductor.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, delegate to the reviewer agent against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not delegate to the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### Kiro IDE

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. When `directive.verification_command_authorized` is `false` and `directive.plan_approval.status` is `approved`, the intent has no authorized **Construction Verification Command** yet. When you are about to run the batch's initial `prepare` (not on the continuation or resume paths above), complete the checkpoint module's verification-command procedure (when a current approval receipt for the command already exists, run the setter without asking again) and re-run `next` first, ahead of any worker brief and that `prepare`. Go on with step (1) without asking again when the person approved a command and `next` still returns `false`, or when they asked to choose the command later; step (3) applies when you reach `check`. Ask it here in Kiro IDE and Kiro CLI v3 alike: each worker's brief then names the approved test command, and the answer no longer falls between the workers and their reviewers, where in Kiro CLI v3 it starts a new chat turn and the reviewers ask again for requests the person had approved for all subagents. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via the `subagent` tool**: delegate every unit in the batch in ONE delegation (whole batches are fine — concurrency is the harness's queueing concern), one parallel task per unit targeting `aidlc-developer-agent`, each implementing its unit in its worktree until the project's convergence check passes. On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists) — if it is set, say so out loud and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged; non-zero = not yet, and you judge retry-vs-escalate. (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (the lying-conductor guard) and serialised-merges the genuine passes. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure"). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation; do NOT re-run `prepare` for it. The swarm never escapes the conductor.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, delegate to the reviewer agent against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not delegate to the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### Codex CLI

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `$aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `$aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via `spawn_agent`**: in ONE turn, spawn one `aidlc-developer-agent` subagent per unit in the batch (they run side by side), each implementing its unit in its prepared worktree until the project's convergence check passes, then `wait_agent` for them. A subagent starts in this session's folder: give each one its unit's worktree path from `prepare` and have it work only under that path (every file it writes, and the working directory of every command it runs). On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists); if it is set, **say so out loud** and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged (the real check passed and no protected file was tampered; under a relaxed or off Guard Policy a changed protected file is kept and its one line comes back in `change_notices`, so tell the person that line); non-zero = not yet, and you judge retry-vs-escalate (knowledge; `send_input` to the same worker continues it). (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (a unit you wrongly claim is refused — the lying-conductor guard) and serialised-merges the genuine passes. For any unit you did NOT claim, attribute *why* it gave up via `--reasons`; the tool records your attribution faithfully but never lets it override a claimed-but-red unit's `error` verdict. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → it returns a failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure" — failure always halts and asks regardless of autonomy mode). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation. The swarm never escapes the conductor — the referee owns the verdict + merge + audit, you own the fan-out + retry decision.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, spawn the reviewer role against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not spawn the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### Cursor

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via the `task` tool**: delegate every unit in the batch in ONE turn, one parallel task per unit targeting `aidlc-developer-agent`, each implementing its unit in its worktree until the project's convergence check passes. On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists) — if it is set, say so out loud and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged; non-zero = not yet, and you judge retry-vs-escalate. (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (the lying-conductor guard) and serialised-merges the genuine passes. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure"). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation; do NOT re-run `prepare` for it. The swarm never escapes the conductor.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, dispatch the reviewer task against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not dispatch the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### Antigravity

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via the `invoke_subagent` tool**: delegate every unit in the batch in ONE turn, one parallel subagent call per unit targeting `aidlc-developer-agent`, each implementing its unit in its worktree until the project's convergence check passes. On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists) — if it is set, say so out loud and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged; non-zero = not yet, and you judge retry-vs-escalate. (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (the lying-conductor guard) and serialised-merges the genuine passes. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure"). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation; do NOT re-run `prepare` for it. The swarm never escapes the conductor.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, dispatch the reviewer task against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not dispatch the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### opencode

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via the `task` tool**: delegate every unit in the batch in ONE turn, one parallel task per unit targeting `aidlc-developer-agent`, each implementing its unit in its worktree until the project's convergence check passes. On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists) — if it is set, say so out loud and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged; non-zero = not yet, and you judge retry-vs-escalate. (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (the lying-conductor guard) and serialised-merges the genuine passes. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure"). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation; do NOT re-run `prepare` for it. The swarm never escapes the conductor.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, dispatch the reviewer task against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not dispatch the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.

---

### GitHub Copilot

The engine selected an eligible Construction batch for swarm execution. Execution is explicit on new workflows and may use gated or autonomous completion approval; a legacy workflow without the execution field retains its autonomy-based route. **You — the live `/aidlc` session — are the conductor: you own the fan-out and the retry loop; `aidlc-swarm.ts` is the deterministic referee you consult, never a loop-owner.** **Before step (1), read and follow §12b "Autonomous Code Generation Plan Contract" above; planning, the engine's Plan Approval question, and the two worker-brief markers are mandatory for every emitted unit.** Apply **Continuing a partially completed batch**, **Before initial protected prepare**, and **Resuming a reviewed batch after Request Changes** above to select continuation or preparation before the steps below; no automatic commit is authorized by an autonomy grant. (1) **`prepare`** the batch: `{{INVOKE}} engine swarm prepare --batch <n> --units <directive.units joined by comma> [--base <branch>] [--repo <name>]` creates the initial isolated worktrees only after the batch preflight (without `--base` they fork from the branch checked out); with `--resume-existing`, use the two resume paths above. Pass `--repo` = the directive's `repo` field when present; for a MULTI-REPO intent where the directive omits `repo`, supply `--repo <name>` for the sibling repo this batch targets (read the recorded set from `/aidlc intent --json`.repos) — `prepare` errors without it on a multi-repo intent. (2) **Fan out via subagent delegation**: delegate every unit in the batch in ONE turn, one parallel delegation per unit targeting `aidlc-developer-agent`, each implementing its unit in its worktree until the project's convergence check passes. On this harness the subagent fan-out is the ONLY swarm mode: `AIDLC_USE_SWARM=1` has no effect here (no Workflow tool exists) — if it is set, say so out loud and proceed with the fan-out, passing `--degraded-from ultracode` on the next referee call so the tool emits `SWARM_DEGRADED`. (3) Both `check` and `finalize` use the intent's recorded, human-authorized **Construction Verification Command**, with or without checkpoints; omit `--check-cmd` (if supplied, it must match). If authorization is missing, complete the checkpoint module's verification-command procedure and `set-construction-verification-command` before running either: it asks the person once. After each unit's worker turn, consult **`check <unit> [--test-file <protected spec>]`** — exit `0` = genuinely converged; non-zero = not yet, and you judge retry-vs-escalate. (4) When the loop settles, **`finalize --batch <n> --units <all> --claimed <the units you believe converged> [--reasons <unit>=<unsatisfiable|budget-exhausted|cap-exhausted>,…]`** re-verifies every claimed unit before merging (the lying-conductor guard) and serialised-merges the genuine passes. **Branch on `finalize`'s exit code:** `0` → this batch's reviewed record evidence and metadata converged; after the required source-landing step above, re-run `next` rather than reporting the stage yet. The engine may first return a `swarm_checkpoint` for the completed batch; resolve it before the next batch. Otherwise it returns the next `invoke-swarm` or the final `run-stage` settle directive; only on that settle directive do you apply the metadata-aware settled-swarm rule above and report its lifecycle outcome. Reporting approved after an intermediate batch would complete the stage with later batches unbuilt. `2` → failure envelope — **take the baton back**: halt and re-engage the human via the halt-and-ask seam (`aidlc-common/protocols/stage-protocol-construction.md` § "Halt-and-ask on failure"). For a `merge_failures` unit (converged but its merge-back failed; no `SWARM_UNIT_CONVERGED` row lands until the merge does), resolve the blocker and re-run `finalize` scoped to that unit: the worktree is preserved and `release-merge` is idempotent, so the retry is a pure re-invocation; do NOT re-run `prepare` for it. The swarm never escapes the conductor.

**Autonomous reviewer boundary.** When an `invoke-swarm` carries `directive.reviewer`, a unit is not claimable at `finalize` merely because `check` passed. In that unit's `prepare`-created worktree, follow stage-protocol-reviewer.md §12a: record `REVIEW_REQUESTED` with `{{INVOKE}} engine log review --stage "<directive.stage>" --unit "<unit>" --reviewer "<directive.reviewer>" --iteration <n> --project-dir "<worktree>"`, dispatch the reviewer task against `directive.stage_file` plus that worktree's unit artifacts and contracts, then record `REVIEW_COMPLETED` with the same command plus `--verdict <READY|NOT-READY>`. The logger stays in the main workspace while `--project-dir` targets the worktree, which also works when a multi-repo worktree contains only the selected sibling repo. A NOT-READY verdict re-invokes the lead in the same worktree, reruns the convergence check, and repeats the reviewer up to `directive.reviewer_max_iterations`. If the one recovery receipt is invalidated again, do not put the Unit in `--claimed` and do not run `finalize`: halt for a human Retry/Abort decision. On Retry, return to the main workspace, abort and discard the old Bolt, then call `next` and follow **Retry after a native worker discard** above for that Unit with the original batch/repo selection; the fresh `BOLT_STARTED` boundary resets review accounting without claiming convergence. Put a unit in `--claimed` only after its terminal review receipt exists; `finalize` verifies the receipt before merge and then merges it into the main audit. When `next` returns the settle `run-stage` after all units converge, do not dispatch the reviewer again; the per-unit receipts already cover the stage, so apply only the metadata-aware settled-swarm completion procedure above. This is model work inside autonomous Construction, not another human prompt.

**After a successful retry discard.** After the `--discard` abort succeeds and
confirms the old attempt was parked, but before rerunning `prepare`, use this
SAY line. Use `On your go-ahead I` only when the human selected Retry; otherwise
use `I`, never implying a human remedy choice that did not happen. Do not
announce a saved snapshot if the abort failed or did not park an attempt.

Select `[saved-files text]` from the returned `parked_mode`:

- `snapshot`: "I saved a snapshot of its tracked files and non-ignored untracked files. Ignored files are not saved, and the snapshot may normalize line endings."
- `branch-tip`: "I kept its committed work; there were no uncommitted files to save."
- `evidence-only`: "Nothing of its working files remained to save; only its review evidence was kept."
- `null`: omit `[saved-files text]`; the fallback descriptor does not establish what was saved.

**SAY:** "[On your go-ahead I|I] set aside the previous attempt at [Unit] because the work changed again after its re-check, and I'm starting a new attempt. [saved-files text] If you want the previous attempt back, ask me to restore it."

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
Restoration does not resume the old attempt or make its review current.
