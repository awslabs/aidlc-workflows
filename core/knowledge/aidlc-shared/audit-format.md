# Audit Event Taxonomy

**Event names MUST match this table exactly.** Do not invent new event types. For stage completions, ALWAYS use `STAGE_COMPLETED` — do not substitute stage-specific names like "Requirements Analysis Complete" or "Code Generated".

Stage lifecycle is report-owned: the conductor requests gate, revision,
completion, and skip outcomes through `tools/aidlc-orchestrate.ts report`.
The state tool entries below are the engine's internal atomic emitters, not
commands a stage or conductor invokes directly.

> Events marked `✓` are MANDATORY.

## Naming Convention

All event names follow `SUBJECT_PAST_VERB` — every event answers "what happened?"

The audit trail's purpose, owning commands, and read commands are explained in
[Audit trail rules](../../aidlc-common/protocols/stage-protocol.md#audit-trail-rules).
This registry names each event's emitter and data; it is not a file-writing
template. Timestamp and event identity belong to the emitter.

## Emitter-Owned Fields

The structured renderer writes exactly one `Timestamp` and one `Event` line per
block; callers must not supply either field. For compatibility, the generic
`audit append --field Timestamp=...` form is still accepted, but its value is
intentionally ignored. Historical shards are not rewritten: readers that parse
whole files must split on `---` and use the first timestamp in each block, or
deduplicate timestamp fields produced by older versions.

**Person Reply.** Where an event carries `Person Reply`, it holds the person's own
messages since the question was shown, each as the harness delivered it and
trimmed, kept by the human-turn hook; the conductor's reading of them is the
event's choice field. The hook keeps a bounded amount, so the field can be
shorter than what was said:
- A stage gate keeps up to 8 messages typed in that chat after the gate was
  shown. When a ninth arrives, or one message is over 8000 characters, none of
  them is attached: the field is absent and a change request records the
  conductor's `--reason` instead.
- Plan Approval keeps the latest 8 replies, each cut to 8000 characters.
- A verification-command, Construction policy, or checkpoint question keeps the
  replies joined in order, the last 8000 characters.
- A picked option in a picker is kept only when it is one of a stage gate's own
  choices; other picked labels are the conductor's text, not the person's words.

**Message Ids.** A row whose Person Reply (or a stage change request's
Feedback) holds the words of several messages names every one of them in
`Message Ids`, oldest first and comma-separated, beside `Message Id` (the
latest), so the row's words and its ids match. A row that stands on one
message, or on the one the conductor named with `--message`, carries
`Message Id` alone.

**Git Name.** A row that records a decision of the person's carries `Git Name`:
the name their git reports for this project (`git config user.name`, the repo's
own setting first, then their global one), the same name the Unit board shows.
It says who was at the keyboard as git reports it. It is not a signature or
proof of identity: anyone can set any name in git. AI-DLC only reads it; it
never sets it, asks for it, or records an email. With no name in git, or in an
unattended run (`AIDLC_UNATTENDED=1`), the field is absent and the row is what
it would be without it. The rows that carry it:
- `GATE_APPROVED` and `GATE_REJECTED` the person decided: a stage gate, a team
  Unit gate, a Unit or batch checkpoint, a Unit merge gate, and the reopen a
  jump of theirs writes; never an autonomous Construction decision (its
  Build and Test loop-back included) or the revision backstop's `Recovered`
  row.
- `PLAN_APPROVAL_RECORDED`, `PLAN_APPROVAL_OVERRIDDEN`,
  `SUMMARY_CONFIRMATION_RECORDED`, `VERIFICATION_COMMAND_RECORDED` and
  `CONSTRUCTION_POLICY_RECORDED`.
- `STAGE_JUMPED`, except one that lands in Construction while it runs on its own;
  `STAGE_SKIPPED` and `UNIT_SKIPPED` whose Reason starts with
  `the person asked to skip it`; `RECOMPOSED` for a skip the person asked for
  or their approval at the compose question.
- `GUARD_POLICY_SET`, `CEREMONY_SET`, `GUARD_DISABLED` and `GUARD_RESTORED`
  with `Source: you`.
- `CHANGE_ACCEPTED` that carries the person's `Message Id`.

## Event Registry (145 events, 27 categories)

### Workflow Lifecycle (10 events)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| ✓ `WORKFLOW_STARTED` | Scope determined, workflow begins | Timestamp, Scope, Request; optional Source Baseline (`sha256:<listing-hash>` or `unbindable`); for a plan composed for this piece of work, Plan, Stages skipped, Stages added; for a plan the composer tailored, ARS Scores (`IAE 0.35, CSU 0.39, VE 0.40, R 0.35, UA 0.30`) and ARS Method (`codekb` or `fallback`) | `tools/aidlc-utility.ts intent-create` |
| ✓ `WORKFLOW_COMPLETED` | All in-scope stages done | Timestamp, Scope, Details | `tools/aidlc-state.ts complete-workflow` |
| ✓ `WORKFLOW_PARKED` | Workflow parked mid-flow for a later session (no stage advanced) | Timestamp, Stage; optional Person Reply (what the person said when they stopped, when the hook kept it), Message Id (the message that holds it) and Message Ids (see Message Ids above) | `tools/aidlc-state.ts park` |
| ✓ `WORKFLOW_UNPARKED` | Park marker cleared on explicit `--resume` re-entry | Timestamp | `tools/aidlc-state.ts unpark` |
| ✓ `WORKFLOW_ARCHIVED` | In-flight or completed intent retired by a human (`Status: Archived`, registry `archived`); record and audit shards preserved | Timestamp, Stage; optional Reason | `tools/aidlc-utility.ts intent archive` |
| ✓ `WORKFLOW_UNARCHIVED` | Archived intent returned to `Running` / `in-flight`, or `Completed` / `complete` when it was archived complete | Timestamp, Stage | `tools/aidlc-utility.ts intent unarchive` |
| `STATE_UPGRADED` | A record an earlier State Version wrote (7, from 2.1.x to 2.3.0) was brought up to the current one in place the first time the engine read it: renamed stages keep their checkbox and plan action, their record folders move to the new name, and an added stage is placed as the engine places any stage a newer release adds; nothing is asked or said | Timestamp, From, To, Renamed (`<old> to <new>`), Stages added, Moved (the record folders, or `none`), Original (the state as it was, kept beside it) | `tools/aidlc-state-upgrade.ts` (the engine's state read) |
| `INTENT_REPOS_CHANGED` | A sibling repo was added to, or removed from, a piece of work that already records repos, at any stage (`intent add-repo <name>` / `intent remove-repo <name>`, or `intent set-repos <name,...>` for the whole set); a repo not cloned here yet was cloned and installed first, and a clone that failed records nothing; written to that intent's own shard | Timestamp, Stage, Repos (the set after the change), Added or Removed (the repo; set-repos lists every name), optional Cloned From (the address it was cloned from, userinfo masked), optional Reason (the agent's `--reason`), optional Person Words (the person's request, `--person-words`), optional Source Baseline Addition (`sha256:<listing-hash>` of the added repo's files at the add, which joins a stage-entry source baseline taken before it), set-repos' Named (`by the person`) | `tools/aidlc-utility.ts intent add-repo` / `intent remove-repo` / `intent set-repos` |
| `INTENT_CHECKOUTS_CHANGED` | A checkout the work's code is kept in where the review would not otherwise see it (a worktree in the harness folder, or one outside the project) was recorded for the review, or taken out again (`intent add-checkout <path>` / `intent remove-checkout <path>`); written to that intent's own shard. The path is text for the record: only the intent's per-clone `.aidlc-engine/source-checkouts.json` is read as the setting | Timestamp, Stage, Path (as typed), Checkouts (the labels after the change, or `none`), and Added or Removed (the one label) | `tools/aidlc-utility.ts intent add-checkout` / `intent remove-checkout` |
| `INTENT_DELETED` | An archived piece of work was deleted (`intent delete <name>`): written first, to the space's own shard (`aidlc/spaces/<space>/intents/audit/`), since the work's own shard goes with its folder; a deletion stopped part way is finished from it, and unarchive puts the work back in the list from its Row once git has brought its folder back | Timestamp, Space, Intent (the work's uuid), Row (its registry row as JSON), Stage; when there is one, Commit (the full id of the commit that has its files), Bolt slugs (the Bolts deleted with it), Documents (ids of the documents added for it alone) | `tools/aidlc-utility.ts intent delete` |

### Phase Lifecycle (4 events)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| ✓ `PHASE_STARTED` | Phase begins (first in-scope stage about to run) | Timestamp, Phase, Stage count, Scope | `tools/aidlc-utility.ts intent-create` (Init phase), `tools/aidlc-state.ts advance` (phase boundary) |
| ✓ `PHASE_COMPLETED` | Crossed a phase boundary | Timestamp, From phase, To phase, Stages completed | `tools/aidlc-state.ts advance`, `tools/aidlc-state.ts complete-workflow` |
| `PHASE_VERIFIED` | Crossed a phase boundary | Timestamp, Phase boundary | `tools/aidlc-state.ts advance`, `tools/aidlc-state.ts complete-workflow` |
| `PHASE_SKIPPED` | Scope excludes phase, or a forward jump passes over it | Timestamp, Phase, Scope, Reason | `tools/aidlc-utility.ts intent-create` (per-phase scope eval), `tools/aidlc-jump.ts execute` (forward jump) |

### Stage Lifecycle (10 events)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| ✓ `STAGE_STARTED` | Stage enters `[-]` Active, or an isolated attempt opens | Timestamp, Stage, Agent; optional Source Baseline when the entered stage declares `workspace_requires`; isolated rows include Workflow (`single-stage:<slug>`) and Scope to bind completion to the selected ceremony policy; optional Answer Mode when the stage reuses the person's earlier answer mode instead of asking (e.g. `guide (reused from requirements-analysis)`) | `tools/aidlc-state.ts advance`, `tools/aidlc-utility.ts intent-create` (init stages), `tools/aidlc-orchestrate.ts next --single` (isolated attempts) |
| `STAGE_AWAITING_APPROVAL` | Stage enters `[?]` (gate open) | Timestamp, Stage, Artifacts, `Next Stage` (the in-scope stage the approval continues to, as the gate reply computes it, or `none`), `Brief Digest` (`sha256:<hex>` of the review brief kept for this gate so far, under `.aidlc-engine/reviews/<stage>/.../briefs/`; usually `none` on a first open, since the agent renders the brief after this row, and set on a re-entry; the approval row carries the digest the person decided on), `Sensor State` (per applicable sensor and declared artifact, `<id>@<path>=passed|failed(<n>) [detail: <path>]|not-run`, failures first, at most 20 spelled out), `Open Decisions` (the count of decisions the artifacts left to the person in an `aidlc-decisions` block, with `Decisions` listing their ids; `unreadable (<file>)` for a block the engine could not read; nothing here refuses a gate), the gate's question record (`Question Id`, `Question Type: gate`, `Question Shows`: `sha256:` over the brief digest and the documents' fingerprint, and `Question Chat` when the command names its chat; see Question records), optional `Recovered=true` (backfilled gate row) or `Revalidated=true` (an already-open gate consumed a blocking-sensor override), optional `Review Kept` on a re-entry (the timestamp of the Request Changes it came back from with the review that request was made on, because nothing of the stage changed after it; that rejection then starts no new review attempt), Approves Together (the per-Unit stages, comma-separated, that the gate's one question named after every Unit was built under unit-major with Unit checkpoints off); a blocking-sensor override also carries Blocking Sensor Override, Blocking Sensor IDs, optional Blocking Sensor Detail Paths, and Blocking Sensor Reasons. Its authorization is the preceding exact `DECISION_RECORDED` → `HUMAN_TURN` → `QUESTION_ANSWERED` pair. Optional Lead Agent On Record (`no` on a `mode: subagent` stage's gate when the record holds no row of its lead agent sent (`SUBAGENT_DISPATCHED`) or finished (`SUBAGENT_COMPLETED`) since the stage's work began (the newest `WORKFLOW_STARTED`, `STAGE_JUMPED` reaching it, or stage-major `STAGE_STARTED`; a rejection is no boundary), read with the same doubts as Reviewer Finished Before Verdict on `REVIEW_COMPLETED`, and never in a swarm; refuses nothing and feeds no fingerprint; an absent field says nothing either way). | `tools/aidlc-state.ts gate-start` (organic, `--recovered` backfill, or override revalidation), `tools/aidlc-state.ts revise` (gate re-entry), `tools/aidlc-state.ts approve` (backstop re-entry after its opening guards pass) |
| `STAGE_REVISING` | Stage enters `[R]` (user rejected gate) | Timestamp, Stage, Revision count, Feedback, optional `Recovered=true` (backfilled by the approve-time revision backstop) | `tools/aidlc-state.ts reject`, `tools/aidlc-state.ts approve` (backstop backfill) |
| ✓ `STAGE_COMPLETED` | Stage finishes (`[x]`) | Timestamp, Stage, Details, Artifacts | `tools/aidlc-state.ts approve` (gated stages; also auto-advances to next), `tools/aidlc-state.ts advance` (non-gated stages), `tools/aidlc-utility.ts intent-create` (init stages) |
| `STAGE_JUMPED` | Forward/backward/redo jump target reached | Timestamp, Direction, Source, Target, Scope; optional Source Baseline. Backward jumps also carry JSON arrays for Changed Upstream Artifacts, Invalidated Downstream Artifacts, and Invalidated Downstream Reviews; under `Unit Ownership: team`, a backward jump to a stage before the per-Unit block, a redo of such a stage, or a forward jump past the block while a per-Unit stage is still open, also carries `Unit Work: kept` (each Unit's per-Unit work stays with its claim) | `tools/aidlc-jump.ts execute` |
| `STAGE_SKIPPED` | Current stage reports a justified skip, or under unit-major no unit owes the stage any more (each skipped or kind-vacuous), or a jump skips it (`[S]`) | Timestamp, Stage, Reason (for a skip the person named, the engine's reason and their words after it) | `tools/aidlc-state.ts skip` (internally routed by `aidlc-orchestrate.ts report --result skipped`), `tools/aidlc-jump.ts execute` |
| `STAGE_DEFINITION_CHANGED` | A finished stage's own definition changed (an AI-DLC update, a plugin, a stage edit) and nothing of the person's work did; the next step was spoken (it carried the line only when the stage now needs an input it did not need) | Timestamp, Stage, Validation Basis (the receipt for the new definition), Details (the line said, or that nothing was) | `aidlc-orchestrate.ts` |
| `STAGE_OUTPUT_AMENDED` | A finished stage's own documents changed (content only, nothing else of the stage's did) before the person's next message after the one its approval names, with no decision since that names another message or none; the next step was spoken, and nothing was said | Timestamp, Stage, Validation Basis (the receipt for the files as they are), Message Id (the message the approval names), Details (`changed before the person's next message after <id>; receipt renewed`) | `aidlc-orchestrate.ts` |
| `SOURCE_WORK_NOT_FOUND` | A code-producing stage (`workspace_requires`) found no new code where it looked: the project folder, the intent's recorded repos, child repos and worktrees found when the check runs, the linked worktrees of each of those, checkouts inside the project its root's git does not track, and the source changes since the stage attempt began. Outcome `told the agent`: the agent's own first report in this attempt was refused; `put to the person`: the approval question went to the person with the note (a later report, the person's own approval, or a first refusal that could not be recorded or read back); `stood aside`: Guard Policy off let the work carry on. One row per outcome per attempt; the approval rows carry the same note as `Source Work` | Timestamp, Stage, Run floor, Outcome, Looked In, Details (the line said, or what the agent was told) | `tools/aidlc-state.ts` (`verifyStageArtifacts`) |
| `SHARED_INPUT_AMENDED` | A shared input a stage used was amended by the owner of the plan; its receipt for the new version stands in for the stage's completion receipt | Timestamp, Stage, Validation Basis, Input; optional Unit, Proposed By, Person Words, Message Id, Amended At Home | `tools/aidlc-unit.ts amend`, a build taking the amendment in |

### Session Events (6 events - hook-owned, independent of workflow lifecycle)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SESSION_STARTED` | A fresh session begins (source=startup or clear; on Kiro IDE, a chat's first prompt) | Timestamp, Source | `hooks/aidlc-session-start.ts` |
| `SESSION_RESUMED` | An existing session resumes (source=resume; on Kiro IDE, a prompt that returns to an earlier chat) | Timestamp, Source | `hooks/aidlc-session-start.ts` |
| `SESSION_COMPACTED` | Context compaction occurred | Timestamp, Current Stage, State Validity | `hooks/aidlc-validate-state.ts` (PreCompact) |
| `SESSION_ENDED` | Claude Code session terminates | Timestamp, Reason, Session (when the host named the chat) | `hooks/aidlc-session-end.ts` |
| `HUMAN_TURN` | A supported prompt-submit or answered-widget seam was observed (the approval/interview gate requires one since the last gate resolution, and a stage gate one sent since the stage started and after the gate was shown, or the message the agent names with `--message`); omitted when the driver declares `AIDLC_UNATTENDED=1` or the prompt arrives in a swarm worker's worktree (a worker's brief is the conductor's, never a person's turn), and never written for a prompt the host made (see `HOST_TURN`) | Timestamp, Session, `Origin: person`, `Source: typed` or `Source: picker` (how the turn arrived; absent on a legacy payload), optional `Message Id` (the hook's record of the message under `aidlc/.aidlc-engine/sessions/messages/<id>.json`, absent when the record could not be written), optional `Reply: command` (the turn was only a command to AIDLC: its own command syntax, `/aidlc ...`, `/aidlc-<runner> ...` or `$aidlc ...` with a flag, scope, verb or noun the engine reads, or a typed switch; words alone after `/aidlc` or `$aidlc`, such as `/aidlc approve the code plan`, are a reply kept without the entry, and so is other text that starts with a slash) (an older record's `Reply: question` marked a question about a switch, such as "skip plan approval?"; nothing writes it now, the agent answers the question, and a reader treats it as a command turn). A decision on an open question does not count a command turn as a reply; optional `Open Question` (the ask type of another engine question on screen when the message came: by default no decision on a question beneath counts it, unless the conductor names the message with `--message`); optional `Picked` (a picker reply's picks, as a JSON list of the labels the person chose); optional `Open Questions` (the ids of the questions open where they replied: shown in this chat, in the stage's questions file, or by a command whose chat was unknown) and `Questions Digest` (JSON: `file`, the questions file of the stage the engine handed out last, and `entries`, one 16-hex digest per entry with its `[Answer]:` lines blanked and line endings normalized), each written only when it holds something; the claim-sources check reads the Assumption Confirmation entry of the reply that accepted that list, and nothing else decides on them yet | `hooks/aidlc-record-human-turn.ts` (UserPromptSubmit + PostToolUse AskUserQuestion) + the per-harness prompt-submit adapters |
| `HOST_TURN` | Never a human turn: a prompt the host made for the agent reached the prompt-submit seam and was not counted as the person's turn (a Kiro Workflows brief or finish notice, a Kiro sub-agent synthesis prompt, a Claude Code background-task notification, subagent hand-back, scheduled wake-up (a `/loop` tick, a CronCreate task, the loop Claude Code arms itself), another Claude session's message, the Claude desktop app's own events, quit note or session brief). Told from a person's message by the host's own record (Kiro's chat record `syntheticUserMessageReason`, Claude Code's transcript `turnOrigin`) or by the whole host sentence, anchored; anything unknown is a person's turn. Nothing of the person's rides on it: no message record, no kept words, no reply, no typed switch, no conversational marker. Claude Code writes a turn's own row only after the prompt hook returns, so a wake-up is first recorded as a `HUMAN_TURN`; the next engine command or hook reads the row and appends a `HOST_TURN` naming that turn's `Message Id`, and from then on that `HUMAN_TURN` is no turn for any reader, its message record is gone and the replies kept for it are withdrawn | Timestamp, optional Session, `Origin: host`, Reason (the host's own word for it, or the sentence's name), Source (`record` or `template`), optional Message Id (the turn it takes back); never the prompt text | `hooks/aidlc-record-human-turn.ts` (UserPromptSubmit, with the Kiro CLI and Kiro IDE adapters deciding for their hosts); `tools/aidlc-claude-turn-origin.ts` (`settleClaudeTurns`, for the turn it takes back) |

`HUMAN_TURN` is chronological presence evidence, not authenticated decision
content. The `--user-input`, `--feedback`, and `--details` fields recorded by
authority-bearing tools are caller-supplied prose, indistinguishable from
human-authored text. Audit shards are operational evidence, not a tamper-proof
human-authorship boundary.

### Initialization Events (3 events — fire IN ADDITION TO `STAGE_COMPLETED`)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `WORKSPACE_SCAFFOLDED` | Directory tree created | Timestamp, Details | `tools/aidlc-utility.ts` handleInit |
| `WORKSPACE_SCANNED` | Workspace detection done | Timestamp, Project type, Details | `tools/aidlc-utility.ts` handleInit |
| `WORKSPACE_INITIALISED` | State file created | Timestamp, Details | `tools/aidlc-utility.ts` handleInit |

### Navigation Events (9 events)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SCOPE_CHANGED` | `--scope` changed existing scope | Timestamp, Old scope, New scope | `tools/aidlc-utility.ts` |
| `PLUGIN_SELECTION_CHANGED` | `select-plugins` changed enabled plugins | Timestamp, Previous Selection, New Selection | `tools/aidlc-utility.ts select-plugins` |
| `DEPTH_CHANGED` | `--depth` changed depth level | Timestamp, Old depth, New depth | `tools/aidlc-utility.ts` |
| `TEST_STRATEGY_CHANGED` | `--test-strategy` changed test strategy | Timestamp, Old strategy, New strategy | `tools/aidlc-utility.ts` |
| `REVIEW_CLASS_CHANGED` | `--review` changed the per-run review override | Timestamp, Old Override, New Override | `tools/aidlc-utility.ts` |
| `SCOPE_DETECTED` | A scope recorded for freeform text | Timestamp, Detected scope, Input text, Source, Matched keywords (optional; present when `Source=keyword`) | `tools/aidlc-utility.ts detect-scope` |
| `RECOMPOSED` | The adaptive composer re-shaped a running workflow's pending stages (suffix flips via `recompose`) | Timestamp, Scope, Stages skipped, Stages added, Stages in Scope, Reason (when given; for a skip the person named, the engine's reason and their words after it) | `tools/aidlc-utility.ts recompose` |
| `WORKSPACE_RECLASSIFIED` | The person said the work is a new project or existing code (`workspace reclassify --project-type`); the folder was scanned again | Timestamp, Old Project Type, New Project Type, Scanned As, Languages, Frameworks, Build System, Nested Root (optional), Repos Recorded (optional), Reverse Engineering; optional Message Id and Person Reply (the message the agent named with `--message` as the one they said it in), or Conductor Summary (words passed in the form before `--message`, the agent's own) | `tools/aidlc-utility.ts reclassify` |
| `SCOPE_SAVED` | The person kept a piece of work's current plan as a reusable scope (`scope save`) | Timestamp, Scope, Saved as, Stages in Scope | `tools/aidlc-utility.ts scope-save` |

### Guard Policy Events (5 events)

Guard Policy (formerly Change Control) is one per-intent setting, `strict`, `relaxed`, or `off`, that decides how far the guards stand aside for a piece of work: what a governed checkpoint does when an input changed after the human approved or confirmed something, and which authority fences hold. Configuration transactions and governed checkpoints emit provenance through the audit library; the public audit CLI refuses these rows.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `GUARD_POLICY_SET` | `config-change --guard-policy <strict\|relaxed\|off>` (the setter the agent runs for a typed or asked-for switch) rewrites the state line, `scope-change` carries a scope-supplied value or explicit setting, or a governed checkpoint observes a memory edit changing the effective value | Timestamp, Old Value, New Value, Source (`you` when the record shows the person asked, `command` for a setter run without that, `scope <name>`, or `<layer>.md`), and on a lowering that is theirs, Person Reply and Message Id (the message the agent named with `--message`). Configuration and scope changes record the previously persisted intent value in Old Value (raw text if invalid; `strict` when no line existed), not the memory-effective value. Checkpoint observations retain effective old/new values. | `tools/aidlc-utility.ts` batches configuration changes, including `applyTypedGuardSwitchPrompt` from `hooks/aidlc-record-human-turn.ts`; `tools/aidlc-lib.ts` (`governedGuardPolicy` through `appendGuardPolicySetRow`) records checkpoint observations |
| `CHANGE_CONTROL_SET` | The retired name of `GUARD_POLICY_SET`, written by releases before the rename. Read as the same setting history; never written by this release | Timestamp, Old Value, New Value, Source | none (read-only legacy row) |
| `GUARD_RESTORED` | `config-change --guard.<fence> on` switched a fence back on for this piece of work after a per-work `off` or forced it on above a policy word that lowers it | Timestamp, Guard (`plan-approval`, `review-freeze`, `state-transition`, `reviewer-scope`), Scope, Source (`you` when theirs, `command` otherwise) | `tools/aidlc-utility.ts` batches configuration changes |
| `GUARD_STOOD_ASIDE` | A fence let an action through instead of refusing it, because that fence was lowered for this piece of work: by the Guard Policy word, by a `guard.<fence>` switch, or by its environment kill switch. A fence is lowered only by the setter the agent runs for the person's typed or asked-for switch, by the scope default, or by trusted environment configuration (the kill switches and the fixture/harness-launch presence bypass); a human turn alone or a picked remedy never lowers one. That configuration is separate from this row's conversational Authority. The row is emitted when an action passes the lowered fence, not when the switch is applied. A ledger that cannot take the row never stops the action: the plan-approval fence's line then says it was not recorded, and the miss goes to the hook health log. The row is the evidence that stands in for the refusal, and the human hears one line beside it | Timestamp, Guard (the fence), Authority (`grant`, `instruction`, or `none`: who was working when it passed, not what opened the fence), Grant (how a grant was proven, when there was one: `turn-marker`, `marker-sequence`, `dispatch-stamp`, or `none`), Actor (`main`, `subagent`, or `unattended`), optional Stage, Tool, Details | `tools/aidlc-lib.ts` (`recordGuardStoodAside`, called by the fence hooks) |
| `CHANGE_ACCEPTED` | A governed checkpoint found that an input changed after a human approval or confirmation and, under `relaxed` or `off` (or, for workspace source that moved after a plan was approved, under every policy), recorded the change and continued instead of refusing. Under `relaxed` or `off` it also records application source that changed during a stage outside every reviewed unit's claims; under every policy it records a stage-entry source record, or the list of files the last swarm landing kept, that is missing on this machine (a fresh clone). Checkpoint `units-generation`: the work's repos changed after Units Generation was approved; under `relaxed` or `off` it is written at the change, under `strict` by the next step once the person has replied to its question (whatever the reply) or when the run is unattended, and the work carries on with the approved Units. The person said that a folder is not their code while a plan was approved (Checkpoint `plan-approval`), or a Unit where no review checks its stage again (`construction-unit`): under every policy one row for that approval, so the folder's files are no change to it. Written once per distinct change: the same Recorded and Current values for the same Checkpoint, Stage, and Unit never produce a second row | Timestamp, Stage, optional Unit, Checkpoint (`plan-approval`, `review-receipt`, `summary-confirmation`, `swarm-batch`, `construction-unit`, `units-generation`), Changed (a bounded path list or `(paths unavailable)`; for `units-generation`, the repos added or left out), Recorded (for `units-generation`, the repo set Units Generation was approved with and when it was approved), Current, Details (the one line the human hears), Message Id (for a `swarm-batch` change the person asked for with `swarm allow-change`, and for a folder left out with `source leave-out`: the message they asked in) | `tools/aidlc-lib.ts` (`recordAcceptedChanges`, called by the checkpoint owners: `aidlc-log.ts decision` / `answer` / `review`, `aidlc-testing-posture.ts begin`, `aidlc-state.ts` gate and completion checks, the plan-approval guard hook, `aidlc-swarm-checkpoints.ts` batch `ask` / `approve`, `aidlc-worktree.ts merge` for a swarm Unit merged over the person's own edits, or from the main checkout as it is when the record of what the stage started from cannot be read or the last landing's list is not on this machine, for `units-generation` the intent repo commands and `aidlc-orchestrate.ts next`, and `aidlc-source-list.ts leave-out`) |

### Ceremony Events (1 event)

Sensors, Learnings, Summary Confirmation, Plan Approval, and Collaborators are independent per-intent `on`/`off` settings. The shared configuration applier batches their provenance with other requested settings through `tools/aidlc-audit.ts appendAuditEntries`; the public audit CLI refuses this event. Environment kill switches affect resolution without rewriting the intent's saved value.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `CEREMONY_SET` | `config-change --sensors\|--learnings\|--summary-confirmation\|--plan-approval\|--collaborators <on\|off>` sets an intent override, or `scope-change` carries a scope-supplied setting to the new scope's default | Timestamp, Key (`sensors`, `learnings`, `summary_confirmation`, `plan_approval`, or `collaborators`), Old, New, Source (`you` for the person's typed switch or a reply of theirs that asked for it, `command` for a setter run without one, or `scope <name>`), and on an off that is theirs, Person Reply and Message Id (the message the agent named with `--message`, and its words as the record kept them); on an off asked in the form before `--message`, Conductor Summary (the agent's own text). Old is the previously persisted intent value (raw text if invalid; scope default when no line existed), not the environment-effective value. | `tools/aidlc-utility.ts` shared settings applier via `tools/aidlc-audit.ts appendAuditEntries` |

### Interaction Events (19 events)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `DECISION_RECORDED` | Before presenting a non-gate structured question, to record the options shown. Consolidated-summary, verification-command, and construction-policy prompts also carry checkpoint identity; verification-command prompts bind the canonical command digest, while construction-policy prompts bind the requested field and value; both record the asking session | Timestamp, Stage, Decision, Options, the question record (`Question Id`, `Question Type`: the checkpoint's name or the Question Kind, else `stage-question`, `Question Shows`, optional `Question Chat`); optional Recommended (the choices at the one-based positions `--recommended-options` named; without that flag, the choices whose labels carry the trailing "(Recommended)" mark; that mark cut either way; written in the list grammar Options uses; a row without it records no recommendation), Checkpoint, Command SHA-256, Field, Value, Session, Questions File, Unit, Attempt Generation, Workflow | `tools/aidlc-log.ts decision` (a Unit checkpoint's and a swarm batch's from `aidlc-bolt.ts checkpoint` and `swarm-checkpoint`, with `Question Type` `unit-checkpoint` and `swarm-batch`) |
| `GATE_APPROVED` | Human approved at gate | Timestamp, Stage, User Input; `Brief Digest` (`sha256:<hex>` of the review brief kept for this gate when the person decided, the brief the agent renders after the gate row is written, or `none`), optional `Decisions Accepted Open` (the ids the gate-open row listed: Approve continues with every open decision accepted as it stands), optional Person Reply (the person's messages since the question was shown, as the human-turn hook kept them, within the limits under Person Reply above; the conductor reported the choice), optional Message Id (on a stage approval whose chat the engine could not name: the message kept for the person's latest reply after the showing, in this machine's own shard, and only when one chat replied since; written instead of Person Reply, never beside it; on a Unit or swarm batch checkpoint's approval, the message record of the latest reply kept for its question, beside Person Reply), optional Message Ids (see Message Ids above), Review Finding Dispositions (version 1 JSON mapping every current open finding to Left open when the person approved without naming it, to Approved autonomously when Construction approved on its own, or to Changed after review when a path its Location names changed after that review and no finished review has seen the change (also one on a document in AI-DLC's own record, whose changes the list names only when the engine recorded the write, or whose Location names no file AI-DLC can find; every open finding when the change names no paths or more paths than it lists), and one the person's approval named to what they said whatever else holds: Fix requested (`--fix-finding`), Accepted risk (`--accept-finding`), `Rejected: <their reason>` (`--reject-finding`) or `Reopened: <their reason>` (`--reopen-finding`, for a finding the reviewer marked fixed); only Accepted risk and Rejected are decisions, so with any other value the finding stays open for the next review, and Left open, Accepted risk and Rejected let a Unit merge over its NOT-READY review; a Unit's checkpoint and a swarm batch's approval record their Units' findings, and a stage's approval nobody gave records none that a Unit's own approval recorded; keyed by review artifact, finding ID, and finding-content fingerprint; optional decided-at severity and reviewed record path/digest bind the decision to its paired review), Review (`not finished` when the person's approval went over a review requested in the attempt that had no verdict, or over the NOT-READY fallback no reviewer gave), `Check` (`not passed` when the person approved the Unit although its check did not pass), Approves Together (the stages this one approval covers, copied from its gate), Approved Together With (on a later listed stage: the first stage, whose approval it stands on), Unit, Gate Scope, Gate Stages, Attempt Generation (team Unit gates); Lead Agent On Record (`no`, as on `STAGE_AWAITING_APPROVAL`, when the record holds no row of the approved stage's lead agent sent or finished since the stage's work began); Unit merge gates also carry Pinned OID, Strategy, Target branch | `tools/aidlc-state.ts approve`, `tools/aidlc-unit.ts gate` |
| `GATE_REJECTED` | Human requested changes | Timestamp, Stage, Feedback; optional Message Id and Message Ids (at a stage gate, the messages Feedback holds; see Message Ids above), optional Person Reply (the person's messages since the question was shown, as the human-turn hook kept them, within the limits under Person Reply above; the conductor reported the choice) and Message Id (the message record of the latest of them) (Unit and swarm checkpoints), Conductor Summary (the conductor's `--feedback`/`--reason` when Feedback holds the person's recorded words and the two differ), Review Finding Dispositions (version 1 JSON for explicit `Rejected: <reason>` decisions and `Reopened: <reason>` decisions on reviewer-resolved findings, from a rejected report or a checkpoint's reject (a swarm batch's rejection carries them on each of its Units' rows); optional decided-at severity and reviewed record path/digest; rows without dispositions change no finding), `Recovered=true` (backfilled by the approve-time revision backstop), Prior Accepted Source Fingerprint (the prior attempt's validated final swarm aggregate; never a replacement completion baseline), Prior Accepted Source Listing (the `Source Listing` that aggregate's landing kept; absent when it has none and on rows an earlier release wrote), Unit, Gate Scope, Gate Stages, Attempt Generation (team Unit gates); Unit merge gates also carry Pinned OID, Strategy, Target branch | `tools/aidlc-state.ts reject`, `tools/aidlc-state.ts approve` (backstop backfill), `tools/aidlc-unit.ts gate`, `tools/aidlc-jump.ts reopen` (a jump back to a per-unit stage under unit-major Construction, a Redo the person asked for on re-entry at a Unit's summary or checkpoint stop, or a change they asked for at the one late question for a listed stage: one Unit-scoped row per reopened Unit, Feedback names the jump or the Redo, or holds the person's words for a change, and Reopen is `jump`, `redo` or `change`; a change also carries User Input Request Changes; a reopen that moved Current Stage back from a later stage also carries Moved From, that stage) |
| `QUESTION_ANSWERED` | Non-gate question answered by user | Timestamp, Stage, Details (for a question with choices, the choice the conductor read from the reply; the reply itself where no hook kept the person's words, or where one reply answers several questions); optional Unit, Attempt Generation; optional Person Reply (for a checkpoint question, the person's messages since the question was shown; for any other question, the message the agent named, or every reply of theirs in this chat that no decision has used yet, whenever the question was logged; as the human-turn hook kept them, within the limits under Person Reply above; the conductor reported the choice); optional Message Id (that message, or the latest of those replies) and Message Ids (see Message Ids above); optional Answer Source `chosen by the agent, reading their message` (`answer --on-instruction`, on the message of theirs the agent read as leaving it the choice, which Message Id names); optional Conductor Summary (words the agent passed with `--on-instruction` in the form before `--message`: its own text, claiming nothing); optional Basis (what the proposed choices rest on: a document and line, code, an earlier answer, or `assumption`; `answer --basis`, context only, never checked); optional Question Type (the engine's own question a command answered, `unit-signoff` or `unit-amend`, which the row closes, so the person's next message is no reply to it) | `tools/aidlc-log.ts answer`; `tools/aidlc-unit.ts sign-off` and `amend` |
| `QUESTION_REPLIED` | A harness question box came back with the person's answer: one row per question it asked, the question as shown and the reply as given (a picked label, several joined with commas, or the words they typed into it). It decides nothing and spends no turn, so the answer stands on record even when no `QUESTION_ANSWERED` is logged for it; only this hook writes it (the public `append` refuses it, and a worktree's audit merge never copies it) | Timestamp, Question, Reply; optional Session, Options (the choices the box offered for that question, as a JSON list of labels), Recommended (the `Recommended` of the question its Question Id names, when the box showed that question's logged choices, the same labels in the same order; otherwise the choices whose label the box showed with the trailing "(Recommended)" mark, the mark cut; as a JSON list), Question Id (the open question in that chat whose exact text the box showed) | `hooks/aidlc-record-human-turn.ts` (Claude Code `AskUserQuestion`, Codex `request_user_input`) |
| `QUESTION_UNANSWERED` | A harness question box came back with no answer (Codex's runs out after about two minutes, or the person dismissed or closed it); spends any earlier human turn so nothing is recorded until the person replies; the hook also hands back the same question re-rendered as numbered prose (labels and order unchanged) for the agent to re-present, so the prose fallback is the engine's, not the conductor's to reconstruct; only this hook writes it (the public `append` refuses it, and a worktree's audit merge never copies it) | Timestamp; optional Session | `hooks/aidlc-record-human-turn.ts` (via the Codex adapter) |
| `QUESTION_ASKED` | The engine handed out one of its own questions that has no row of its own when asked: the code plan question, a question `next` asks (where the work belongs, which plan, who builds the Units, the project type, which repos), or the go-ahead for a system install the guard held (beside its `SYSTEM_INSTALL_BLOCKED`; `SYSTEM_INSTALL_ALLOWED` answers it). Written once per question; the same question handed out again keeps its id (see Question records) | Timestamp, Question Id, Question Type (the ask type), Question Shows, Stage; optional Question Chat, Unit or Units, Options (JSON list), State Digest (engine asks), Ask Id (the code plan question's own record), Questions File, Question Text SHA-256 | `tools/aidlc-orchestrate.ts`, `tools/aidlc-plan-approval-ask.ts`, `hooks/system-install.ts` |
| `QUESTION_SHOWN` | A question still open was shown in a chat it was not asked or shown in before (a new chat, a resume, a clone), or the code plan question was shown with its plans changed | Timestamp, Question Id, Question Type, Question Chat; optional Question Shows (what it shows now), Stage, Unit, Ask Id, Questions File (the file it was asked from) | `tools/aidlc-state.ts gate-start`, `tools/aidlc-orchestrate.ts`, `tools/aidlc-plan-approval-ask.ts` |
| `REQUEST_ROUTED` | The person sent the words a routing question asked about to separate new work or to reshaping the plan; the words answer no question the work in progress has open, and a decision on it needs a later reply | Timestamp, Request; optional Session, Message Id (the reply the route stands on: the chat's latest since the last decision) | `aidlc-orchestrate.ts` |
| `SUMMARY_CONFIRMATION_RECORDED` | Consolidated-summary choice recorded after the matching prompt and a fresh human turn; reserved from the public audit CLI | Timestamp, Stage, Details, Checkpoint, Questions File, Questions SHA-256, Hash Scope (required on new receipts; legacy rows may omit it), Summary Authorization Id (on a `Looks correct` receipt: sha256 over the attempt, stage, Unit, workflow, questions path, confirmed-content hash, and choice; identical confirmations mint the same id, changed answers a new one; legacy rows omit it); optional Unit, Workflow, Feedback (on a `Request changes` receipt whose reply said what to change: the person's words), Person Reply, Message Id and Message Ids (see Message Ids above) | `tools/aidlc-log.ts answer --checkpoint summary-confirmation` |
| `VERIFICATION_COMMAND_RECORDED` | Human approved an intent's Construction verification command through the matching pending decision's one-shot challenge and exact offered choice: the person's own reply to it, in the chat that asked or in a new one while it is the newest question asked; unrelated human turns do not authorize it. The latest current-workflow receipt authorizes only the matching state command and is reserved from the public audit CLI. In an attended run that command runs only in a copy of the project where the person approved it; in another copy the person is asked once first. An unattended run (`AIDLC_UNATTENDED=1`) uses the latest receipt as it is | Timestamp, Stage, Checkpoint (`Construction Verification Command`), Command SHA-256 (hex SHA-256 of the canonical trimmed single-line command), Command Label (the full canonical command: at most 1024 characters, no control or display-spoofing characters), User Input (`Approve`), Session; optional Workflow; optional Person Reply (the person's messages since the question was shown, as the human-turn hook kept them, within the limits under Person Reply above; the conductor reported the choice) | `tools/aidlc-log.ts answer --checkpoint verification-command` |
| `CONSTRUCTION_POLICY_RECORDED` | Human approved a Construction policy change through the matching pending decision's one-shot field/value challenge and exact offered choice, replied to in the chat that asked or a new one (workflows that asked this question; the conductor now runs the typed setter when the person asks). The latest current-workflow receipt for the field authorizes only its requested value and is spent when the setter applies it. Reserved from public audit append and worktree audit merge | Timestamp, Stage, Checkpoint (`Construction Policy`), Field (`Construction Checkpoints`, `Construction Execution`, or `Construction Iteration`), Value, Session, User Input (`Approve`); optional Person Reply (the person's messages since the question was shown, as the human-turn hook kept them, within the limits under Person Reply above; the conductor reported the choice) | `tools/aidlc-log.ts answer --checkpoint construction-policy` |
| `CHECKPOINT_VERIFICATION_RECORDED` | Construction checkpoint verifier finished the authorized command and wrote its proof under the audit lock. Verification requires the latest current-attempt receipt to match the proof id, evidence fingerprint, current command digest, and run floor with `Verified: true`; a proof JSON alone cannot authorize approval. On a checkout with no proof file at all, the receipt stands in for the proof of a Unit already approved whose evidence is unchanged. Reserved from public audit append and worktree audit merge | Timestamp, Unit, Kind (`unit` or `skeleton`), Stage (last checkpoint stage), Stages, Verification Id, Fingerprint, Command SHA-256, Exit Code, Verified (`true` or `false`), Run floor; optional `Check Not Passed` (`approved in words` when the Unit's check did not pass and the person said to approve the Unit as it is; `Message Id` is the message they said it in; `Verified` stays `false`); optional Attempt Generation; optional Blocking Checks (`<stage>:<sensor>@<binding digest>=passed|overridden`), Checked Outputs (JSON: checked file to its line-ending-normalized SHA-256), Blocking Sensor Override, Blocking Sensor IDs, Blocking Sensor Detail Paths, Blocking Sensor Reasons (when the Unit's blocking gate checks ran at the checkpoint) | `tools/aidlc-construction-checkpoints.ts verifyConstructionCheckpoint` |
| `PLAN_APPROVAL_RECORDED` | Provenance that Code Generation consumed a protected Plan Approval challenge/response receipt; this Markdown row is not authorization evidence. `Directive Epoch` is recorded for diagnosis and never compared: the approval binds to `Plan Target`, `Run floor` (the stage attempt), and `Approval Fingerprint` (the plan content) | Timestamp, Stage, Details, Checkpoint, Plan Target, Intent, Directive Epoch, Run floor, Approval Fingerprint, Questions File, Questions SHA-256, Prompt SHA-256, Session; optional Person Reply (the person's messages since the question was shown, as the human-turn hook kept them, within the limits under Person Reply above; the conductor reported the choice) | `tools/aidlc-log.ts answer --checkpoint plan-approval` |
| `PLAN_APPROVAL_SKIPPED` | Code Generation started from a plan nobody was asked to approve, because plan approval is off for this piece of work (the scope default, the person's own switch, or the machine switch `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1`). It records the fingerprint of the plan handed over to be built, so the trail shows what ran, and never claims a person approved it. With plan approval turned on before that build starts, the plan is asked about, and the answer after this row is the plan's last word. The questions file reads `[Answer]: Plan approval off` and the protected receipt is marked skipped; reserved from the public audit CLI | Timestamp, Stage, Details (`Plan approval off`), Checkpoint, Plan Target, Intent, Directive Epoch, Run floor, Approval Fingerprint, Questions File, Questions SHA-256, Prompt SHA-256, Source (where the off setting came from), Unit (when Unit-scoped) | `tools/aidlc-plan-approval-ask.ts` (the engine, when it hands over the build: on `next`, or on the `continue` that delivers the build's last rules part) |
| `PLAN_APPROVAL_OVERRIDDEN` | The human broke the glass: after the refusal that offers it was shown, they asked for the plan to be built anyway in a reply (their own words or a pick, recorded by the human-turn hook) and the conductor ran `answer --override-file` with their reason after the normal receipt path refused. The receipt this row accompanies binds to plan content and stage attempt only; source certification is skipped for it. Always paired with a `PLAN_APPROVAL_RECORDED` row carrying `Override: yes`; reserved from the public audit CLI | Timestamp, Stage, Reason (verbatim), Failed Checks (the normal path's refusals, separated by a vertical bar), Session, Unit (or `stage-level`), Fingerprint; optional Person Reply (their latest reply since the offer; absent when the host passed no words) | `tools/aidlc-log.ts answer --checkpoint plan-approval --override` |
| `REVIEW_REQUESTED` | Conductor dispatches the §12a reviewer sub-agent; reserved from the public audit CLI. Structurally malformed rows are non-authoritative and do not consume an ordinal | Timestamp, Stage, Reviewer, Iteration, Artifact Fingerprint (`sha256:<hex>` from one stable snapshot of every declared artifact exactly as dispatched for review, with CRLF text read as LF), Request Id (`review:<32 lowercase hex>`, minted per request; the completion row and the review record echo it), Review File (the record-relative file this request's review is read from; a request recorded without it predates per-request review files, and its review is read from the pass's shared `<iteration>.review.md`), optional Unit + Attempt Generation (authoritative-DAG per-unit claims), Source Fingerprint on `workspace_requires` stages, Unit Source Fingerprint (manifest bytes + claimed source listing) on per-unit `workspace_requires` stages, optional Retry (`pending-request`, accepted once after a modern binding exists), optional Upgrade (`legacy-request`, one bounded modernization of a valid request recorded before request ids or source binding), optional Recovery (`stale-receipt`) plus Recovery Cause (`artifact`, `source`, or `artifact+source`), optional Person Asked (`true` on a pass past the stage's passes or its spent recovery, or one that would otherwise wait for its Unit's approved build, that the conductor recorded as the person's request with `--person-asked` and the message they asked in, named with `--message`: sent since that review was last requested, and one the message proof's request form proves (`proveMessage` in `aidlc-message-store.ts`)) plus Person Reply (their replies in this chat that no decision has used yet, when the hook kept any; or the words of the message named with `--message` when it is not one of them), Message Id (the latest of them, or that message) and Message Ids (see Message Ids above), optional Before Build (`true` on a Code Generation request recorded while an ordered build of its Unit had not started, so its review saw nothing of that build; written only where this checkout holds the approval's own receipt), optional Checkouts Recorded (each checkout a Unit's claim lay in where the source walk did not reach, recorded by this request before its binding, as `<label> (<path>)`), optional Replaces Request Id (the Request Id of the pending request at the same scope and pass whose outputs or source changed before its verdict, or `none` for one recorded before request ids; the new request takes that pass, does not count against the review budget, carries the replaced request's Recovery and Recovery Cause when it was the recovery request, and is replaced the same way if it is interrupted in turn; a row whose Replaces Request Id names no such request counts as an ordinary request). Rows written under the retired appendix protocol also carry Review Appendix Artifact, Review Appendix Offset, Review Appendix Prior Digest, Review Appendix Prior Length, and Review Challenge; they stay readable, and a completion of such a request echoes them unchanged so the pair still binds | `tools/aidlc-log.ts review` |
| `REVIEW_COMPLETED` | Reviewer verdict recorded; gates approval and is reserved from the public audit CLI. Malformed rows are ignored without consuming their pending request | Timestamp, Stage, Reviewer, Iteration, Verdict, Request Fingerprint (must match the request), Artifact Fingerprint (the same stable snapshot: the reviewer writes no artifact, so the reviewed bytes are the requested bytes), Request Id (must match the request), Review Record (record-relative path `.aidlc-engine/reviews/<stage>/stage/<attempt>/<iteration>.json` or `.aidlc-engine/reviews/<stage>/units/<unit>/<attempt>/<iteration>.json`) + Review Record Digest (`sha256:<hex>` over the record bytes; a record that no longer hashes to it is not the review), optional Unit + Attempt Generation (per-unit claims), Request Source Fingerprint + Source Fingerprint (identical request-time source identity on `workspace_requires` stages), Source Listing on `workspace_requires` stages (the content-addressed listing the reviewer saw, so the completion can tell an AI-DLC update after the review from a change to source; absent when the source moved during the review, when it could not be kept, and on rows an earlier release wrote; under strict, when only files Git ignores and does not track moved, it is the request's listing), Unit Source Fingerprint or Unit Source Binding Bypass on per-unit `workspace_requires` stages, Review Challenge only for the deprecated appendix migration path, Recovery only for the one stale-receipt recovery pass, optional Workflow for isolated runs, optional Review Headings Made Level 3 (each review-file heading line the logger recorded as `###`, as `line N: <a trimmed preview of that line, up to 120 characters>`; nothing else in the review changes, and the record keeps the full text), optional Review Finished (`no` on the NOT-READY fallback recorded when a retried review still wrote no whole review: no reviewer gave the verdict; feeds no fingerprint), optional Review Verdict Dictated (`yes` or `no`, the reviewer's own `**Verdict Dictated:**` line as written: whether the brief it was given named the verdict to write or to prefer; `yes` is said to the person once with the verdict and, under strict, once at the gate; a missing or unreadable line writes no field; feeds no fingerprint), optional Reviewer Finished Before Verdict (`no` when the verdict was recorded with no `SUBAGENT_COMPLETED` row of the request's reviewer since the request carrying the `Review File Digest` for its review file (another agent finishing is not the reviewer finishing), on a host whose harness declares `agentFinishRecorded` (Claude Code), or elsewhere when the `SUBAGENT_DISPATCHED` rows since the request show a helper sent, every one closed by its completion and none of them the reviewer, outside a delegated worktree, with no background agent sent since, no completion row since that names no agent, and no completion hook run since that left no row or recorded a failure: no reviewer had finished; said to the person once with the verdict and, under strict, once at the gate; feeds no fingerprint), optional Testing Contract (Code Generation only, and not in a swarm worker's checkout: the Testing Contract hash in force when the verdict was recorded; a Code Generation completion reads a contract that moved after the terminal review as the next build's; feeds no fingerprint) | `tools/aidlc-log.ts review --verdict` |
| `PIPELINE_LINK_COMPLETED` | A declared pipeline link returned in order; current-attempt receipts gate pipeline approval and are reserved from the public audit CLI | Timestamp, Stage, Link, Position (`k/N`), optional Repo (required by the protocol for multi-repo chains), optional Workflow (`single-stage:<slug>` for isolated runs) | `tools/aidlc-log.ts link` |

`Hash Scope: confirmed-content-v2` identifies the questions-file digest used by
newly emitted receipts. The digest algorithm is unchanged: normalize CRLF and
lone CR to LF, preserve the original order and raw bytes of retained sections,
trim trailing whitespace once from the resulting content, then hash UTF-8 with
SHA-256. The visibility view does not replace the raw digest input: comments,
code, HTML, and a leading BOM in retained content remain bound.

Heading and answer recognition now follows the built-in `Bun.markdown`
CommonMark/GFM parser through `markdownBlocks` and its `visibleMarkdownLines` projection. Text inside
raw HTML blocks (CommonMark kinds 1–7) is never a heading, answer, or control
tag. The digest includes every visible Q<n> section and each
`Requested Changes Feedback` section, including follow-up questions added after
an assumption decision. Exactly one visible top-level `Assumption Confirmation`
section is valid only after the summary and is excluded, along with its
contents and an immediately preceding blank-separated thematic separator. The
exclusion ends at any line spelled as a top-level `## Q<n>` or
`## Requested Changes Feedback` heading, even inside raw HTML or code, so a
heading the parser does not see can only widen the confirmed content. A
`Q<n>` or `Assumption Confirmation` heading counts with or without a leading
emoji decoration, by the rule the claim-sources sensor uses. A
same-named pre-summary section remains part of the confirmed digest. The
excluded assumptions and answer remain subject to the stage's existing
decision/answer and sensor checks. Any other recognized heading after the
summary is invalid. Heading-like text in comments, code spans, fenced or
indented code, and HTML attribute values is not a section.

`confirmed-content-v1` is the supported legacy scope: it used the same
raw-content digest algorithm with the former hand-written Markdown visibility
rules. For documents unaffected by the parser upgrade, v2 digests are
byte-identical to v1. Existing receipts migrate as follows:

- A `confirmed-content-v1` receipt whose recorded digest equals the current v2
  digest is accepted. v1 is compared under current semantics, so in-flight
  workflows on unaffected documents are not forced to reconfirm.
- If that v1 digest differs, completion refuses because the content semantics
  may have changed: the receipt predates the Markdown-parser upgrade, so either the confirmed content
  changed after confirmation or raw HTML content that v1 treated as confirmed
  text is no longer part of it. Raw HTML headings and control tags are now
  excluded from Markdown recognition. Re-present the summary and reconfirm,
  which records a v2 receipt. The refusal names the raw-HTML exclusion and
  never asserts that an edit happened.
- A `confirmed-content-v2` digest mismatch retains the existing
  “changed after confirmation” refusal and recovery.
- A receipt with no `Hash Scope` retains the legacy whole-file SHA-256 and
  existing recovery text. An in-flight unscoped receipt needs fresh human
  confirmation to create a scoped receipt before an allowed post-confirmation
  append can recover.
- An unknown scope still refuses as an invalid hash scope.

The duplicate-confirmation / earlier-identical-confirmation path resolves v1
receipts through the same v2 hash function. Stored receipts are not rewritten.

Summary-confirmation authority comparisons preserve append order within one
audit shard. Across shards, different timestamps establish order; equal
timestamps are causally unordered. Completion fails closed when such a tie
could change the current attempt, selected receipt, or whether an artifact was
written after confirmation, and requires fresh evidence with a later timestamp.

#### Question records

Every question AI-DLC asks carries one `Question Id` (eight hex digits, the id
space a stored request's question already uses) on the row that asks it: the
gate's `STAGE_AWAITING_APPROVAL`, every `DECISION_RECORDED`, and a
`QUESTION_ASKED` for the engine's own questions that have no row of their own.
Beside it: `Question Type` (`gate`; a logged question's checkpoint name or
Question Kind, else `stage-question`; `unit-checkpoint`, `swarm-batch`; an
engine question's ask type, `plan-approval` for the code plan question),
`Question Chat` (the chat it was asked in, when the command names it), and
`Question Shows` (`sha256:` over what it asks the person to judge). The same
question shown again in another chat keeps its id and writes `QUESTION_SHOWN`;
a clone finds an open question by its slot (type, stage, Unit) on the committed
record. A question in a questions file is digested entry by entry with its
`[Answer]:` lines blanked and line endings normalized, so an answer written in
and Windows line endings change nothing. The ids are recorded only: nothing
reads them to decide anything yet.

### Unit Configuration and Lifecycle Events (16 events, unit-major Construction)

The interactive twin of the swarm's `SWARM_UNIT_*` ledger. `UNIT_COMPLETED` is
the completion receipt the engine's coverage walk prefers over bare artifact
existence once any receipt exists for the stage; the emitting verb verifies
the unit's required artifacts as regular files on disk before committing it.
`Run floor` is an exact boundary token (`<event>:<timestamp>#<ordinal>`), so
same-second attempts within one shard cannot reuse receipts. Equal-time
boundaries in different shards are causally unordered and use a deterministic
`AMBIGUOUS:<timestamp>#<digest>` floor; prior receipts cannot match it.
Unit-major stages key the floor to workflow/jump/rejection boundaries because
their work can precede their own `STAGE_STARTED`. A changed Construction policy
is not a boundary: a `STAGE_STARTED` recorded while stage-major flooring was in
force (the policy the next `CONSTRUCTION_POLICY_SET` found) stays one after a
switch to unit-major iteration or checkpoints, and one recorded while unit-major
flooring was in force stays ignored by a Unit receipt's floor after a switch back to
stage-major with checkpoints off, so Units finished before either switch keep their
receipts. A Unit with its own reopen (a Unit-tagged `GATE_REJECTED`) has its receipts
floored on that Unit in every mode, so the reopen stays its boundary across either switch. A stage's first `STAGE_STARTED` recorded after its Units finished in a unit-major walk (the late gate cascade, possibly after a switch back) is not a restart of it. `UNIT_SKIPPED` settles one
unit's beat when the stage's condition does not apply to that unit: the unit
owes the stage nothing in that attempt (like a unit whose kind prunes every
output), while every other unit still does. The stage is marked skipped only
once no unit owes it.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `UNIT_OWNERSHIP_SET` | Unit-major ownership mode is set before unit activity starts, or solo work switches to `team` because a teammate took a Unit from another machine | Timestamp, Mode; optional Home Location, Reason | `tools/aidlc-state.ts set-unit-ownership`, `tools/aidlc-unit.ts` (the switch) |
| `UNIT_GATE_RHYTHM_SET` | Team-owned gate rhythm is set before the first team Unit gate, or kept as once per Unit when a teammate's take switches solo work to teams. `unit-end` over after every stage applies only on the message the lead asked in, named with `--message`, or on their own command at their own terminal, never unattended | Timestamp, Rhythm; optional Person Reply and Message Id (that message and its words, as the human-turn hook kept them) | `tools/aidlc-state.ts set-unit-gate-rhythm`, `set-unit-ownership` (the switch) |
| `LEAD_SIGN_OFF_SET` | The lead switched their own sign-off of each taken Unit's result on or off at the lead's project. Off applies only on the message the lead asked in, named with `--message`, or on their own command (`/aidlc unit lead-sign-off off` typed whole, or at their own terminal), never unattended | Timestamp, Mode; optional Person Words, Person Reply and Message Id (the message `--message` names, when it proves, and the lead's own words in it, whole) | `tools/aidlc-unit.ts lead-sign-off` |
| `LEAD_HERE_SET` | The lead said, in a checkout that did not make the plan (another machine), that they lead the work there, so the lead's own questions are put there | Timestamp; optional Person Words (the lead's own words, whole), Message Id | `tools/aidlc-unit.ts lead-here` |
| `UNITS_ASSIGNED` | The lead asked, at the lead's project, to build a Unit there (`assign --here`) | Timestamp, Here; optional Person Words | `tools/aidlc-unit.ts assign` |
| `UNIT_TAKEN_IN` | A person or a team took one Unit of the lead's work in, as a build of their own in their space | Timestamp, Unit, Team, Home Location, Home Work, Home Attempt, Home Commit, Copy Fingerprint, Home Approvals; for an early take only, Early On: each Unit it started on, `; ` between them, as `<unit>: <repo> <branch> <head>, ...` with each repository it started from there, or the Unit's name alone where it changed none of the take's repositories | `tools/aidlc-unit.ts take` |
| `UNIT_PUSHED` | Whoever built a Unit pushed its branch in each repo it changed and sent the result back to the lead's project | Timestamp, Unit, Branch, Repos | `tools/aidlc-unit.ts push` |
| `CONSTRUCTION_POLICY_SET` | A typed setter applied a changed Construction Iteration, Checkpoints, or Execution value; the attempt floor reads it so a switch in either direction (to unit-major iteration or checkpoints on, or back to stage-major with checkpoints off) keeps finished Units' receipts. During Construction a change applies only on the message the person asked in, named with `--message` (or a current `CONSTRUCTION_POLICY_RECORDED`), never unattended | Timestamp, Field, Value, Previous Value, Construction Iteration, Construction Checkpoints; optional Person Reply and Message Id (that message and its words, as the human-turn hook kept them) | `tools/aidlc-state.ts set-construction-iteration`, `set-construction-checkpoints`, `set-construction-execution` |
| `UNIT_STARTED` | A unit's work begins on an inline per-unit stage; refused while another unit of the stage is open | Timestamp, Stage, Unit, Run floor; optional Attempt Generation | `tools/aidlc-state.ts unit start` |
| `UNIT_PAUSED` | A unit stops before completion; the checkpoint carries why and what comes next | Timestamp, Stage, Unit, Run floor, Reason, Next Action; optional Attempt Generation, Set Aside For (the Unit the person asked for meanwhile; the walk takes it first) | `tools/aidlc-state.ts unit pause` |
| `UNIT_RESUMED` | The paused unit is explicitly resumed (the engine hard-stops until this) | Timestamp, Stage, Unit, Run floor; optional Attempt Generation | `tools/aidlc-state.ts unit resume` |
| `UNIT_COMPLETED` | The unit's work is done AND its required artifacts are regular files on disk (verified at emit) | Timestamp, Stage, Unit, Run floor; optional Attempt Generation | `tools/aidlc-state.ts unit complete` |
| `UNIT_SKIPPED` | Under unit-major, the stage's condition does not apply to this unit (or the person asked to skip it for this unit), reported for the walk's live (stage, unit) beat, or a forward jump moves this unit past the stage | Timestamp, Stage, Unit, Reason (for a skip the person named, the engine's reason and their words after it), Run floor | `tools/aidlc-state.ts skip --unit` (internally, by `aidlc-orchestrate.ts report --result skipped --unit`, or by `aidlc-jump.ts execute --units` for each step the jump skips) |
| `UNIT_MERGED` | Main landed the pinned candidate content and folded this Unit's row; transported receipts now satisfy main's floors. For a Unit built as work of its own: every repo it changed merged, by the lead's project's check | Timestamp, Unit, Owner, Pinned OID, Merge commit OID, Attempt Generation; for such a build Built By and Merged In in place of the two OIDs | `tools/aidlc-state.ts fold-unit-merge`, `tools/aidlc-unit.ts` (the lead's project's merge check) |
| `UNIT_SENT_BACK` | The lead's Build and Test sent a Unit back to whoever built it, in the failure's words; its earlier `UNIT_MERGED` no longer stands, so its next merge is recorded again | Timestamp, Unit, Owner, Attempt Generation; optional Failure (the text its builder hears), Person Reply and Message Id (the lead's own word to send it back, from the message it came in) | `tools/aidlc-unit.ts send-back` |
| `UNIT_MERGE_TAKEN_BACK` | The lead took back a merge counted by their own word or by a pull request they named as the Unit's build, by naming the right number for that repository or by opening the Unit again; its earlier `UNIT_MERGED` no longer stands, so its next merge is recorded again | Timestamp, Unit, Attempt Generation; optional Person Reply and Message Id (the lead's own words, from the message they came in) | `tools/aidlc-unit.ts merged --pull-request`, `release` |

### Artifact Events (3 events — hook-emitted)

The artifact hook emits for writes in either the active intent's record tree or
the active space's shared `codekb/<repo>/` tree.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `ARTIFACT_CREATED` | New artifact written in the active intent record or space-level codekb tree | Timestamp, Tool, File, Context, optional Summary Authorization Id (the active summary confirmation for the written stage and Unit at write time, read from `<record>/.aidlc-engine/summary-authorization/<stage>/stage.json` or `<record>/.aidlc-engine/summary-authorization/<stage>/units/<unit>.json`; absent when no confirmation is active) | `hooks/aidlc-write-audit-log.ts` (PostToolUse; Write to net-new path) |
| `ARTIFACT_UPDATED` | Existing artifact modified in either tree | Timestamp, Tool, File, Context, optional Summary Authorization Id (as for `ARTIFACT_CREATED`) | `hooks/aidlc-write-audit-log.ts` (PostToolUse; Edit, or Write overwriting existing) |
| `ARTIFACT_REUSED` | Re-use decision on backward jump or per-repo pipeline reuse evidence; only `Decision=keep` grants the pipeline exemption; reserved from the public audit CLI | Timestamp, Stage, Decision, Artifacts, optional Repo, optional Workflow (`single-stage:<slug>` for isolated freshness-bound reuse), optional Unit (the Unit a per-Unit Keep names, or with Source `Redo on re-entry`: the person's Redo answered the question for that Unit's step), and on a `keep` under an active summary confirmation `Summary Authorization Id` and `Kept Outputs` (`<sha256> <record-relative path>; ...`) | `tools/aidlc-state.ts reuse-artifact`, `tools/aidlc-log.ts answer` at a question logged with `--question-kind artifact-reuse` (not at Reverse Engineering), `tools/aidlc-jump.ts reopen --via redo` |

### Subagent Events (4 events - hook-emitted)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SUBAGENT_DISPATCHED` | A helper is sent; reserved from the public audit CLI | Timestamp, Agent Type (a crew's roles as one value, `unknown` when the dispatch names none), optional Dispatch Agent (a Kiro reviewer copy, recorded under its request's reviewer) | `hooks/aidlc-deliver-stage-rules.ts` (PreToolUse, on the paths that let the dispatch go); `hooks/aidlc-log-subagent.ts` for a SubagentStart forwarded by Cursor's and Kiro IDE's adapters |
| `SUBAGENT_COMPLETED` | Subagent task finishes; reserved from the public audit CLI | Timestamp, Agent Type, optional Agent ID, optional Message | `hooks/aidlc-log-subagent.ts` (SubagentStop) |
| `SUBAGENT_PROMPT_UNMATCHED` | Advisory, never a human turn: a Copilot prompt arrived within seconds of a subagent start in the same chat and matched no recorded subagent brief, so it was not counted | Timestamp, optional Session, Agent, Counted (always `no`), Reason (no brief matched, or the brief record could not be read) | `tools/aidlc-audit.ts appendSubagentPromptUnmatched` (Copilot adapter `record-human-turn`) |
| `REVIEW_VERDICT_DICTATED` | No longer written. Earlier releases had the plan-approval guard record a reviewer dispatch whose brief carried a rendered `**Verdict:**` line; the reviewer now says so itself in its review file (`**Verdict Dictated:** yes\|no`, recorded on `REVIEW_COMPLETED` as `Review Verdict Dictated`). Kept registered so audits and worktree deltas written before still read and merge | Timestamp, Agent Type (the reviewer), Verdict, Tool, Request Id | reserved (no longer written; historical rows only) |

### Reviewer Enforcement Events (2 events - hook-emitted)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `REVIEWER_SCOPE_BLOCKED` | A per-unit reviewer's tool call was refused for reaching into sibling units' `construction/` paths (the §12a read-scope bound) | Timestamp, Guard, Reason (`reviewer-read-scope`), Tool, Target, Stage, Unit, Session when the host names the chat | `hooks/aidlc-reviewer-scope.ts` (PreToolUse) |
| `REVIEW_FREEZE_BLOCKED` | A file-tool or shell `produces[]` write was refused because it would invalidate a fresh READY review receipt before the gate (the §12a terminal-receipt ordering) | Timestamp, Guard, Reason (`review-receipt`), Tool, Target, Stage, optional Unit, Session when the host names the chat | `hooks/aidlc-review-freeze.ts` (PreToolUse) |

### Guard Refusal Events (2 events - hook-emitted)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `STATE_TRANSITION_BLOCKED` | A delegated agent's lifecycle or routing command was refused because only the main workflow session may change stage status or routing | Timestamp, Guard, Reason (`delegated-lifecycle`), Tool, Target; Session when the host names the chat | `hooks/aidlc-state-transition-guard.ts` (PreToolUse) |
| `STAGE_RULES_BLOCKED` | Stage rules were not delivered to a subagent: the assembled brief exceeded the hook output limit (`Reason: oversize`) or a required rule file could not be read (`Reason: rules-unreadable`) | Timestamp, Guard, Reason; Session when the host names the chat | `hooks/aidlc-deliver-stage-rules.ts` (PreToolUse) |

### Plan Approval Enforcement Events (4 events - hook-emitted, one written by `log change`)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `PLAN_APPROVAL_BLOCKED` | A code-generation developer-agent dispatch or workspace mutation was refused: the target lacked a current, explicitly approved plan contract (stage Steps 2-3 must precede Step 4), the stage rules were still arriving, the build's start could not be recorded, or the runtime lock folder is held | Timestamp, Guard, Reason (`plan-approval`, `rules-arriving`, `start-record`), Tool, Stage; Target, Unit and Session when the refusal has them | `hooks/aidlc-plan-approval-guard.ts` (PreToolUse) |
| `GUARD_DISABLED` | Either a tool call passed the Plan Approval guard because its deterministic off-switch (the disable environment variable documented in the hooks reference) was set while a workflow existed (one row per streak: the hook appends only when the newest row in the active shard is not already this event for the same guard), or a CLI setter lowered it for the person's typed or asked-for switch or through the fixture/harness-launch presence bypass | Timestamp, Guard (`plan-approval-guard` from the hook; `plan-approval`, `review-freeze`, `state-transition`, or `reviewer-scope` from the switch), Tool (hook rows) or Scope and Source (`you` when theirs, `command` otherwise; switch rows), and on a switch row that is theirs, Person Reply and Message Id (the message the agent named with `--message`, and its words as the record kept them) | `hooks/aidlc-plan-approval-guard.ts` (PreToolUse); `tools/aidlc-utility.ts` batches the switch rows, including `applyTypedGuardSwitchPrompt` from `hooks/aidlc-record-human-turn.ts` |
| `ASKED_CHANGE_ALLOWED` | Where nothing is built at Code Generation, the plan-approval guard let a call through because the person's turn stood behind it (their own request, or their go-ahead after the refusal), or, in a Unit's build, the message the agent named as asking for a change still stands (`UNIT_CHANGE_REQUESTED`): in a Unit's build whose Code Generation is approved, or at the lead's project while it waits on its Units (the wait `next` recorded with the board). The row says that turn stood, never that they approved; the agent's own change there is refused (`PLAN_APPROVAL_BLOCKED`). Also, at any stage, the reviewer-scope guard let a collaborator sent again after the person's message replace the contribution file of an earlier dispatch that had not reported back | Timestamp, Stage (`code-generation`; absent for a contribution file), Tool, Target (the project-relative path or paths, the command on one line cut at 160 characters, or the developer dispatch), Unit (the build's) or Waiting (`<unit>=<team>` pairs, `open` for a Unit left open; neither for a contribution file), Message Id (the turn's message), Person Reply (their words, when the record kept them); Session when the host names the chat | `hooks/aidlc-plan-approval-guard.ts`, `hooks/aidlc-reviewer-scope.ts` (PreToolUse) |
| `UNIT_CHANGE_REQUESTED` | The agent named the person's message that asked for a change to a Unit built and approved here, in the reply its approval had already used ("Approve, and move the page files"); the engine proved the message as a request's (on this work, their words, not spent) and read none of its words. A change to that Unit runs on it while that message still stands, never on an unattended run | Timestamp, Unit, Message Id, Person Reply (their words, when the record kept them) | `tools/aidlc-log.ts change` |

### System Install Events (3 events - hook-emitted)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SYSTEM_INSTALL_BLOCKED` | The agent ran an OS package manager install (`apt-get install`, `dnf install`, `brew install`, `winget install` and the like, with or without `sudo`) at any stage or in an isolated run, with no turn of the person's standing since the last decision, no message of theirs named for its packages (`SYSTEM_INSTALL_REQUESTED`) and no one plan they approved naming it (a plan built with plan approval off names nothing): the command waits until they say so | Timestamp, Guard (`plan-approval-guard`), Reason (`system-install`), Tool, Target (the command, on one line, cut at 160 characters), Stage; Session when the host names the chat | `hooks/aidlc-plan-approval-guard.ts` (PreToolUse), through `hooks/system-install.ts` |
| `SYSTEM_INSTALL_ALLOWED` | The same kind of install was let through because the person's turn stood behind it (their own request, or their go-ahead after the hold), or the message the agent named as asking for its packages (`SYSTEM_INSTALL_REQUESTED`) still stands; the row says that message stood, never that they approved, and the host's own prompt or `sudo` can still stop the command | Timestamp, Stage, Command, Message Id (the turn's or the named message), Person Reply (their words, when the record kept them); Session when the host names the chat | `hooks/aidlc-plan-approval-guard.ts` (PreToolUse), through `hooks/system-install.ts` |
| `SYSTEM_INSTALL_REQUESTED` | The agent named the person's message that asked for a system package install, one an approval or another decision had already used ("Approve. Then install shellcheck"); the engine proved the message as a request's (on this work, their words, not spent) and read none of its words. An install of these packages runs on it while that message still stands | Timestamp, Packages (a JSON list, as named), Message Id, Person Reply (their words, when the record kept them) | `tools/aidlc-log.ts install` |

### Documents (3 events)

The DocumentKB is a **space-level** store, so all three events land in the space-level audit shard (`spaces/<space>/intents/audit/`) even for an intent-scoped document — the intent UUID is recorded as a field rather than selecting the shard. This keeps one document's history in one place across an `associate`/`dissociate` scope change. These events are provenance, **not a backup**: deleting the whole `documentkb/` tree destroys the per-document records, so document ids, tombstones, and intent links do NOT survive it — the next `sync` re-indexes the surviving originals as brand-new rows. Only a lost `index.json` alone is recoverable (`sync` rebuilds it from the per-document `metadata.json` files).

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `DOCUMENT_INDEXED` | A customer document was indexed into the DocumentKB for the first time (from `onboard`, and from `sync`'s fresh-document branch) | Timestamp, Space, Document, Source, Digest, optional Intent | `tools/aidlc-knowledge.ts` |
| `DOCUMENT_UPDATED` | An indexed document's record changed — a new revision, a re-extraction, a move, a summary, or an intent association change (from `associate`, `dissociate`, `rebind`, `summarize`, `onboard`'s edited-row branch, `sync`'s moved/changed/retried branches, and the idempotent audit-repair pass) | Timestamp, Space, Document, Change, optional Intent | `tools/aidlc-knowledge.ts` |
| `DOCUMENT_REMOVED` | The original is gone; the row became a metadata-only tombstone and extracted content was deleted (from `sync`) | Timestamp, Space, Document, Last Path, Last Digest | `tools/aidlc-knowledge.ts` |

All three are written to the **space-level** shard (`intents/audit/`), not an intent's,
even when the document carries `related_intent_ids`. A document outlives any single
intent and `associate`/`dissociate` can move its scope, so filing its provenance under
the active intent would split one document's history across shards. An
`associate`/`dissociate` that changes nothing emits **no** event: a per-call event
would fill the ledger with non-changes and break reconstruction-from-the-ledger.

### Utility Events (1 event)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `HEALTH_CHECKED` | `--doctor` completed | Timestamp, Request, Details | `tools/aidlc-doctor.ts` via the shared utility collector |

### Error/Recovery Events (3 events)

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `ERROR_LOGGED` | Tool CLI exited non-zero via `error()`, or the Stop hook first delivered a distinct engine error directive | Timestamp, Tool, Command, Error; optional Source, Exit Code, Observed By, Error Fingerprint | `tools/aidlc-lib.ts emitError` (called by every tool's `error()` helper) and `hooks/aidlc-continue-workflow.ts` |
| `RECOVERY_COMPLETED` | User answered the compaction-awareness prompt | Timestamp, Choice, Current Stage | `tools/aidlc-state.ts acknowledge-compaction` |
| `COORDINATION_STOOD_ASIDE` | Advisory: the Copilot adapter could not find or trust its coordination record for an AI-DLC command (no record for this project and intent, a record it could not read, or a workflow state that moved after the record was written), so it let the command reach the engine, which answered from disk, instead of refusing it | Timestamp, optional Session, Command (`next`, `continue`, `report`, or `park`), Reason | `tools/aidlc-audit.ts appendCoordinationStoodAside` (Copilot adapter `guard-tool-call`) |

Stop-hook delivery deduplicates the most recent 32 fingerprints in FIFO order,
including intent, session, state, stage, and the diagnostic bounded to 2,000 UTF-8
bytes. Repeats do not refresh retention; a diagnostic evicted by 32 newer errors
can produce another `ERROR_LOGGED` on delivery.

### Construction Bolt Events (4 events)

Emitted only during Phase 3 (Construction). See `stage-protocol.md` Terminology for Bolt as a sprint-like iteration whose intended Unit grouping is recorded during Delivery Planning (2.9), while runtime batching comes from the Unit dependency graph. `BOLT_STARTED` / `BOLT_COMPLETED` (and swarm-path `BOLT_FAILED`) are emitted from `aidlc-bolt.ts` on the swarm / worktree path; a default gated run does not record them. `AUTONOMY_MODE_SET` is emitted by `aidlc-bolt.ts set-autonomy` after the ladder on any walk, including a default gated run.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `BOLT_STARTED` | Swarm / worktree path only: `aidlc-bolt.ts start` for one Unit and its worktree. Not emitted on a default gated stage-major run. | Timestamp, Bolt names, Batch number, Walking skeleton (true/false), optional Bolt slug, Base commit, Base Source Listing (when `--worktree`; the listing is the content-addressed raw-aware source baseline propagated from worktree creation), and Attempt Generation (team Unit claim) | `tools/aidlc-bolt.ts start` |
| `BOLT_COMPLETED` | Swarm / worktree path only: `aidlc-bolt.ts complete` for that same Unit/worktree. Does **not** close the batch — `SWARM_COMPLETED` does. | Timestamp, Bolt names, Batch number, optional Bolt slug (when --merge), optional Attempt Generation (team Unit claim) | `tools/aidlc-bolt.ts complete` |
| `BOLT_FAILED` | A Bolt failed during code-generation, or was explicitly aborted by the user | Timestamp, Failed Bolt, Error summary, optional Bolt slug (halt-and-ask correlation surface read by `aidlc-worktree info --slug`), optional Reason (`aborted` for explicit abort), optional Succeeded siblings, optional Attempt Generation (team Unit claim) | `tools/aidlc-bolt.ts fail` and `tools/aidlc-bolt.ts abort`; `tools/aidlc-state.ts set-construction-execution serial` closes the Bolts a side-by-side build prepared and never landed the way `abort` does (worktrees kept) |
| `AUTONOMY_MODE_SET` | User answered the ladder prompt after the walking skeleton | Timestamp, Mode (`autonomous` or `gated`); optional Message Id (the person's message that granted `autonomous`, named with `--message`; a grant uses it up) | `tools/aidlc-bolt.ts set-autonomy` |

### Worktree (7 events)

Emitted during Phase 3 (Construction) when Bolts run inside per-Bolt git worktrees. Worktree primitive emits `WORKTREE_*`; state fork/merge subcommands emit `STATE_*`; audit fork/merge subcommands emit `AUDIT_*`.

New `Worktree path` values are project-relative
(`.aidlc/worktrees/bolt-<id8>_<slug>`); `Branch name` records
`bolt-<id8>_<slug>` verbatim. Readers resolve paths against the project root and
remain compatible with legacy absolute values and provenance-matched legacy
Bolts. `Bolt slug` stays the bare human/audit identifier. `<id8>` is the same
intent registry UUID suffix used by Unit claims; retained source refs use
`refs/aidlc/reviewed-source/<id8>/<slug>/<commit>`. See
[Bolt identity](worktree-info-schema.md#bolt-identity) for naming and legacy policy.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `WORKTREE_CREATED` | Per-Bolt git worktree created from main on Bolt start | Timestamp, Bolt slug, project-relative Worktree path, Branch name, Base branch, Base commit, Base Source Listing (`sha256:<hash>` over the raw-aware source listing computed from the immutable base before the audit-first create), Repo (recorded selector or `-` for the workspace root), optional Intent record and Swarm Unit/Batch/Stage/Run floor provenance | `tools/aidlc-worktree.ts` (`create`) |
| `WORKTREE_MERGED` | Bolt's worktree merged back to main on gate approval | Timestamp, Bolt slug, Worktree path, Target branch, Strategy | `tools/aidlc-worktree.ts` (`merge`) |
| `WORKTREE_DISCARDED` | Bolt's recoverable working-tree snapshot (or remaining branch tip) and reviewed source refs parked under `refs/aidlc/parked/<id8>/<slug>/<stamp>/` before audit emission, then live checkout and branch removed | Timestamp, Bolt slug, Worktree path, Repo (recorded selector or `-` for the workspace root), Reason, Parked ref (namespace prefix), Parked commit (snapshot commit marked by `<parked ref>/snapshot`, remaining branch tip marked by `<parked ref>/branch-tip`, or `-` when no commit could be parked; legacy unmarked heads are snapshots only when the commit author is `AI-DLC <aidlc@localhost>` and its subject starts with `aidlc: parked bolt-<slug> at `) | `tools/aidlc-worktree.ts` (`discard`) |
| `STATE_FORKED` | State file forked to worktree on Bolt start | Timestamp, Bolt slug, Worktree path, Source state hash, Target state hash, optional Attempt Generation (team Unit claim) | `tools/aidlc-state.ts` (`fork`) |
| `STATE_MERGED` | Worktree's state merged back to main state on gate approval | Timestamp, Bolt slug, Worktree path, Source state hash, Target state hash, Conflict resolution | `tools/aidlc-state.ts` (`merge`) |
| `AUDIT_FORKED` | Audit log forked to worktree on Bolt start (audit-of-intent — emit precedes the byte-copy) | Timestamp, Bolt slug, Source Audit Hash, Fork Boundary, optional Attempt Generation (team Unit claim) | `tools/aidlc-audit.ts` (`audit-fork`) |
| `AUDIT_MERGED` | Worktree's audit entries appended to main audit on gate approval; per-Bolt entry order preserved, cross-Bolt order reflects merge-completion order. The review records named by the delta's paired `REVIEW_COMPLETED` rows are carried into the main intent record first, digest-verified, or the merge refuses | Timestamp, Bolt slug, Entries Merged, Source Audit Hash, Fork Boundary, Fork Timestamp | `tools/aidlc-audit.ts` (`audit-merge`) |

### Practices (4 events)

Emitted by the Inception stage `practices-discovery` and by the Construction orchestrator at runtime. The stage emits at the affirmation gate; the orchestrator emits at runtime via `--type empty` (fallback advisory) and `--type override` (discriminator-field for the bolt-plan-marker-conflict path).

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `PRACTICES_DISCOVERED` | Greenfield or brownfield lead draft, three support contributions, human interview, and lead integration completed; drafts await affirmation | Timestamp, sources scanned, drafts produced | `tools/aidlc-state.ts` `practices-event --type discovered` |
| `PRACTICES_AFFIRMED` | Team approved practices at the practices-discovery affirmation gate; content promoted to `aidlc/spaces/<active-space>/memory/team.md` and `project.md` | Timestamp, affirming user, sections written, mandated/forbidden rules appended | `tools/aidlc-state.ts` `practices-promote` |
| `PRACTICES_OVERRIDE` | Cross-row promotion failed during practices-discovery affirmation, OR walking-skeleton stance from active-space `team.md` overrode bolt-plan's marker for the current Bolt | Timestamp, Reason (discriminator); per-path field set: write-failure path emits Reason + Failure detail only (no Bolt fields); bolt-plan-marker-conflict path emits Reason + Bolt slug + Practices Stance + Bolt-Plan Marker. The two field sets do not overlap, so doctor filters by `Reason` and routes by either name family — `write-failure-*` for the affirmation promotion path, `bolt-plan-marker-conflict` for the orchestrator runtime path | `tools/aidlc-state.ts` `practices-promote` (write-failure path); `tools/aidlc-state.ts` `practices-event --type override` (bolt-plan-marker-conflict path — discriminator-field disambiguation, no separate event) |
| `PRACTICES_SECTION_EMPTY` | Orchestrator read a practices section that returned empty; falling back to org defaults (advisory-only) | Timestamp, Section name, Fallback source | `tools/aidlc-state.ts` `practices-event --type empty` |

### Merge Dispatch (3 events)

Emitted when Construction's Bolt-merge step calls aidlc-pipeline-deploy-agent via Task to determine the merge strategy from team practices prose. Emitted via the `aidlc-bolt dispatch-event` subcommand. The orchestrator brackets each aidlc-pipeline-deploy-agent dispatch — pre-call INVOKED, post-call RETURNED on successful parse, FALLBACK on timeout/malformed-YAML. Audit-of-intent semantic: INVOKED emits before the LLM Task call (no disk side-effect for the dispatch itself; reconciliation by slug + timestamp window). Doctor reconciles orphan INVOKED rows.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `MERGE_DISPATCH_INVOKED` | Orchestrator dispatched aidlc-pipeline-deploy-agent with current practices section + Bolt context | Timestamp, Bolt slug, Practices section excerpt; optional Pinned OID + Attempt Generation + Pin Transaction | `tools/aidlc-bolt.ts` `dispatch-event --event MERGE_DISPATCH_INVOKED` |
| `MERGE_DISPATCH_RETURNED` | Agent returned parsed YAML with strategy, target branch, confidence, notes | Timestamp, Bolt slug, Strategy, Target branch, Confidence, Notes; optional Pinned OID + Attempt Generation + Pin Transaction | `tools/aidlc-bolt.ts` `dispatch-event --event MERGE_DISPATCH_RETURNED` |
| `MERGE_DISPATCH_FALLBACK` | Agent timed out or returned malformed YAML; orchestrator fell back to org defaults — critical observability hook | Timestamp, Bolt slug, Fallback reason, Defaults applied; optional Pinned OID + Attempt Generation + Pin Transaction | `tools/aidlc-bolt.ts` `dispatch-event --event MERGE_DISPATCH_FALLBACK` |

### Sensor Events (6 events)

Emitted by the deterministic-sensor system. The sensor dispatcher emits the five `SENSOR_*` events. When a gate fire gives no verdict and has no result row, the gate closes it with `SENSOR_COULD_NOT_RUN`, after a `SENSOR_FIRED` of its own if the dispatcher wrote none (`recordUnfinishedFire` in `tools/aidlc-sensor-record.ts`); the paired-coverage doctor row emits `GUARDRAIL_LOADED` with `Scope: all`, because doctor reads the full resolved guardrail set without an active stage (the per-workflow org → project → phase → stage scoping in the When-clause below describes the steady-state loader, not doctor's unscoped read). `fire_on: write` sensors run from the PostToolUse hook on matching writes; `fire_on: gate` sensors run once per matching existing declared deliverable (`upstream-coverage` and `claim-sources` once per output folder; at Reverse Engineering, `required-sections` and `upstream-coverage` once for the stage) before `gate-start` opens the first gate, `revise` re-enters it, or the approve-time revision backstop attempts recovered re-entry. Their advisory ones also fire once earlier in an attempt, at the review request or (when no review was asked for) the report that opens the gate, on the scope's outputs, with `Unit` on the rows for a Unit's request. A gate the engine approves itself under Construction autonomy runs only blocking gate sensors (advisory evidence has no reader there). Blocking severity is enforced only for gate-fired sensors in this release; write-fired failures remain advisory.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SENSOR_FIRED` | Dispatcher invoked a sensor against a stage output, from either a matching PostToolUse Write/Edit or gate-boundary deliverable dispatch; for a gate fire whose dispatcher wrote no row and gave no verdict, the gate writes it with the paired `SENSOR_COULD_NOT_RUN` | Timestamp, Fire id, Sensor ID, Stage slug, optional Unit (the Unit the per-Unit stage was working, from the active directive; echoed on the terminal row), Output path | `tools/aidlc-sensor.ts` `fire`; for a gate fire with no verdict, the gate through `recordUnfinishedFire` in `tools/aidlc-sensor-record.ts` |
| `SENSOR_PASSED` | Sensor completed and reported no findings (also: tool-unavailable, and a failure whose detail file could not be written; see the Note footnote) | Timestamp, Fire id, Sensor ID, Stage slug, optional Unit, Output path, Duration ms | `tools/aidlc-sensor.ts` `fire` |
| `SENSOR_FAILED` | Sensor completed and reported findings; detail file written at `<record>/.aidlc-engine/sensors/<stage-slug>/<sensor-id>-<fire-id>.md` | Timestamp, Fire id, Sensor ID, Stage slug, optional Unit, Output path, Detail path, Findings count, optional Failed outputs (a fire over a set of files: the failing ones, the first 20, then `and N more`) | `tools/aidlc-sensor.ts` `fire` |
| `SENSOR_COULD_NOT_RUN` | The check could not run: its script could not start, exited non-zero (not 127), was stopped by a signal, or printed no verdict. It checked nothing, so it is never a pass and never a failure; the gate names it in one line and stops nothing (a blocking gate binding still refuses, as it needs a verified pass) | Timestamp, Fire id, Sensor ID, Stage slug, optional Unit, Output path, Duration ms, Note (`script-error: <reason>`: `spawn-failed: <code>`, `exit-<n>`, `external-sigterm`, `signal-<name>`, `bad-output`, `unknown`; or `dispatch-error: <reason>` when a gate fire gave no verdict: `timeout`, `spawn-failed: <code or unknown>`, `signal-<name or unknown>`, `exit-<n>`, `bad-output`) | `tools/aidlc-sensor.ts` `fire`; for a gate fire with no verdict, the gate through `recordUnfinishedFire` in `tools/aidlc-sensor-record.ts` |
| `SENSOR_BUDGET_OVERRIDE` | Sensor exceeded its configured cap (registry / binding / depth-derived per the three-layer cap model) and was terminated or skipped | Timestamp, Fire id, Sensor ID, Stage slug, optional Unit, Output path, Cap layer, Cap value, Observed value | `tools/aidlc-sensor.ts` `fire` |
| `GUARDRAIL_LOADED` | Guardrail loader resolved the scope-hierarchical guardrail set for the active workflow (org → project → phase → stage); doctor's paired-coverage check reads from this event | Timestamp, Scope, Path, Rule count | `tools/aidlc-utility.ts` |

> The `Note` field on `SENSOR_PASSED` is optional. It carries `tool-unavailable` when the per-sensor script exits 127, or `script-error: detail-write-failed: <reason>` when a failing check's detail file could not be written. A script that could not run is `SENSOR_COULD_NOT_RUN`, never a pass. Those remain advisory for write-fired sensors, but a blocking gate binding requires a verified pass, so any `Note`, a check that could not run, a dispatcher failure, a malformed verdict, or a budget override refuses gate entry. Pair correlation is via `Fire id` (echoed verbatim from `SENSOR_FIRED` to the terminal row); `Output path` alone does not disambiguate repeated write dispatches or a later gate dispatch of the same sensor + stage + path tuple.

> **Pair by `Fire id`, not by audit-row index.** Write dispatch can fan out one tool call across several sensors, while gate dispatch fans each gate-bound sensor across the existing deliverables (one fire per file, per folder or per stage). Terminal rows may interleave by spawn duration, so `findAllEvents("SENSOR_FIRED")[i]` does NOT pair with `findAllEvents("SENSOR_PASSED")[i]` by index. Audit-walking consumers (the `sensor_firings[]` populator, doctor, designer) MUST match terminal rows to FIRED rows via the 8-hex `Fire id` correlator.

### Learning Loop (3 events)

Emitted by stage-protocol §13 (Learnings Ritual). The runtime-graph compile emits `MEMORY_EMPTY` when a just-approved stage's memory.md has zero non-blank entries under the four standard headings. The learning-gate tool emits `RULE_LEARNED` when the user keeps a surfaced or free-text learning (a learning IS a practice — it lands as a practice line under the routed heading in `{project,team}.md`) and `SENSOR_PROPOSED` when a learning installs a sensor binding (manifest + originating stage `sensors:` frontmatter). Doctor reads `MEMORY_EMPTY` rows over time to detect systematic diary-skipping across stages.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `MEMORY_EMPTY` | A stage approval triggered a runtime-graph compile and the stage's memory.md had zero non-blank entries under any of the four §13 headings | Timestamp, Stage | `tools/aidlc-runtime.ts compile` |
| `RULE_LEARNED` | The learning gate persisted a kept learning as a practice line under the routed heading in `{project,team}.md` | Timestamp, Stage, Candidate-ID, Content-Hash, Destination, Heading, Source | `tools/aidlc-learnings.ts persist` |
| `SENSOR_PROPOSED` | The learning gate scaffolded a project-tier sensor manifest and bound it to the originating stage's `sensors:` frontmatter | Timestamp, Stage, Candidate-ID, Sensor ID, Manifest path, Matches, Destinations, Source | `tools/aidlc-learnings.ts persist` |

### Swarm (9 events)

Six events emit from the swarm referee `aidlc-swarm.ts` — the deterministic verdict surface the conductor consults — and `SWARM_SOURCE_MERGED` emits from `aidlc-worktree.ts` after application source lands in main. The referee is stateless (no iteration counter): `prepare` captures the exact stage-attempt token, stamps the Unit/Batch/Stage/Run floor into `WORKTREE_CREATED` plus worktree metadata, forks the per-unit worktrees, and emits `SWARM_STARTED` with both the prepared batch and the full attempt-bound Unit obligation set (and `SWARM_DEGRADED` when the conductor reports a loud downgrade); `finalize` requires that prepared token to still match the current attempt before merging, then preserves it on each convergence row. Completion compares the live authored DAG with that durable obligation set and refuses shrink or expansion until the DAG is restored or the stage attempt restarts. A worktree prepared by the immediately preceding unstamped release remains finalizable only when its frozen audit prefix proves the matching legacy `SWARM_STARTED`, `BOLT_STARTED`, `STATE_FORKED`, and `AUDIT_FORKED` sequence, the fork hash still matches, all three worktree mirrors exist, and the derived frozen attempt still equals the current attempt; this compatibility path never emits a backdated start or adopts a stale worktree. It re-verifies the conductor's claimed-converged set, snapshots the exact declared record artifacts plus the bound `source-manifest.json`, serialised-merges those records and AIDLC metadata for the genuine passes, and emits the per-Unit pair (`SWARM_UNIT_CONVERGED` / `SWARM_UNIT_FAILED` — except a converged unit whose record/metadata merge-back failed, which gets neither row until a finalize retry merges it), the per-failed-Unit baton row (`SWARM_BATON_RETURNED`), and the batch tally (`SWARM_COMPLETED`). Source merge then requires authority correlated to durable worktree provenance and the current Bolt/batch/stage attempt, links the main checkout from the stage-entry baseline or the prior attempt's validated final aggregate recorded on `GATE_REJECTED`, and emits `SWARM_SOURCE_MERGED`. Rejection never replaces the completion baseline. The opening link is revalidated against that trusted predecessor; later links must form an exact fingerprint chain. A pre-binding worktree whose convergence predates immutable source fields retains the historical branch merge; modern incomplete authority fails closed and does not advance batch routing. If Git mutation lands but `SWARM_SOURCE_MERGED` cannot be appended, the command preserves the worktree and reports a non-retryable `[merge-succeeded:<sha>]` failure: do not rerun the merge, because no authenticated recovery receipt exists; restart the stage attempt or use the explicit source-freshness off-switch only with human approval. If `SWARM_SOURCE_MERGED` did land and only subsequent worktree, branch, or retained-ref cleanup failed, rerunning the same merge performs cleanup-only reconciliation without reapplying source or duplicating authority. The `check` subcommand emits nothing — it is an advisory verdict that informs the conductor's retry decision. Because the loop and its cap live in the driver, the per-Unit rows carry no `Iterations` / `Cap value` fields.

When the person asks for files in the main checkout to change while the Units are built under a strict Guard Policy, `allow-change` emits `MAIN_CHECKOUT_CHANGE_ALLOWED`. When the person asks a second chat to build a batch another chat started, `take-over` emits `SWARM_TAKEN_OVER`.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SWARM_STARTED` | Swarm referee `prepare` captured the exact attempt and forked a batch of dependency-linked Units | Timestamp, Batch number, Unit names, Unit obligations, Concurrency cap, Stage, Run floor, Landing branch (the branch checked out in the Units' repo, when one is), Session (the chat that started the batch, where the host names its chats) | `tools/aidlc-swarm.ts` |
| `SWARM_UNIT_CONVERGED` | A swarm Unit re-verified green (and untampered), its exact declared record artifacts plus bound source manifest landed, and its AIDLC metadata merge-back landed; unless explicitly bypassed, finalize also verified the current global/unit source bindings and raw-aware base-to-worktree footprint against reviewed source-manifest claims | Timestamp, Batch number, Unit name, Stage, Run floor, Command SHA-256 (the authorized Construction Verification Command's digest; rows from an earlier release may lack it), optional Source Fingerprint and Source Commit (immutable reviewed source accepted by `aidlc-worktree merge`), or `Source Freshness Bypass: true` when finalize explicitly used `AIDLC_SKIP_SOURCE_FRESHNESS=1` (the freshness/unit/footprint guarantees do not apply and merge must repeat the switch) | `tools/aidlc-swarm.ts` |
| `SWARM_SOURCE_MERGED` | The immutable reviewed source for one current-attempt swarm Unit landed in main and extended the aggregate source chain | Timestamp, Batch number, Unit name, Stage, Run floor, Previous Source Fingerprint, Source Fingerprint, Source Listing (the content-addressed listing the landing left; absent when it could not be kept and on rows an earlier release wrote), Source Commit, Merge commit, Repo (recorded selector or `-` for the workspace root), Settled by hand (the paths the landing settled by hand where it clashed, or `-` when none; absent on rows an earlier release wrote); when the landing differs from the reviewed source: Landed changes (paths whose landed bytes differ from the reviewed worktree: through the person's hooks or filters, or combined by hand where the landing clashed with a Unit landed before it; never cut, however many; a row an earlier release wrote for a landing of more than 20 such paths names the first 20 and then `+N more`) and Driver merges (paths a merge driver the person configured merged) | `tools/aidlc-worktree.ts merge` |
| `MAIN_CHECKOUT_CHANGE_ALLOWED` | Under a strict Guard Policy, while the Units are built in parallel, the person asked for files in the main checkout to change: the plan-approval guard lets those writes in, and the landing, the next batch's prepare and stage completion keep them (each keep is a `CHANGE_ACCEPTED` row with the same Message Id) | Timestamp, Stage, Run floor (the Code Generation attempt it holds for), Paths (a JSON list of project-relative paths), Person Reply (their words, when the message has them), Message Id | `tools/aidlc-swarm.ts allow-change` |
| `SWARM_TAKEN_OVER` | The person asked a second chat to build a side-by-side batch another chat on this clone started and has not landed: `next` hands that chat the batch from then on, and says in the other one that its other chat took the build over | Timestamp, Batch number, Stage, Run floor, Session (the chat that takes it over), Person Reply (their words, when the message has them), Message Id | `tools/aidlc-swarm.ts take-over` |
| `SWARM_UNIT_FAILED` | A swarm Unit failed the `finalize` re-verify (not claimed, claimed-but-red, or tampered) | Timestamp, Batch number, Unit name, Reason | `tools/aidlc-swarm.ts` |
<!-- Reason for a CLAIMED-but-red / tampered unit is always the tool's own verdict (`error`); for a DECLINED (unclaimed) unit it is the conductor's typed attribution via `finalize --reasons` (`unsatisfiable` / `budget-exhausted` / `cap-exhausted`, defaulting to `cap-exhausted`) — the tool records the conductor's knowledge call, it does not judge unsatisfiability itself (D-I). -->
| `SWARM_BATON_RETURNED` | A swarm Unit returned the baton to the conductor for orchestrator-mediated coordination | Timestamp, Batch number, Unit name, Reason | `tools/aidlc-swarm.ts` |
| `SWARM_COMPLETED` | All Units in the batch finished (converged or failed); batch closed | Timestamp, Batch number, Converged count, Failed count | `tools/aidlc-swarm.ts` |
| `SWARM_DEGRADED` | `AIDLC_USE_SWARM=1` was requested but the Workflow tool was unavailable, so the conductor ran the subagent floor (loud-degrade) | Timestamp, Batch number, Requested driver, Fallback driver | `tools/aidlc-swarm.ts` |

### Commit Provenance (1 event)

Emitted by `aidlc attest anchor` when a commit is observed to have landed reviewed source claims. Enrichment ONLY: `aidlc attest resolve` never reads these rows — attribution stays a pure function of committed content (REVIEW_COMPLETED receipts + committed `reviewed-source-<hash12>.tsv` evidence) — so a commit that was never anchored still resolves identically. One row per involved intent per (commit, repo); re-anchoring dedupes, and commits already carrying a `SWARM_SOURCE_MERGED` receipt for the same (commit, repo) are skipped rather than double-recorded.

| Event | When | Required Fields | Emitter |
|-------|------|-----------------|---------|
| `SOURCE_COMMITTED` | A commit's changed paths were attributed to reviewed units (an explicit `anchor` invocation, or the opt-in session-start reconcile sweep) | Timestamp, Commit, Repo (recorded selector or `-` for the workspace root), Units, Attributed Paths, Observed (`session` \| `reconciled`) | `tools/aidlc-attest.ts anchor` (runAnchor — also called by the session-start hook's sweep when `AIDLC_SESSION_ANCHOR=1`) |

## Hook-Generated Format

Hooks emit events through the same library emitter as orchestrator-driven emissions (`appendAuditEntry` from `tools/aidlc-audit.ts`). Hook-emitted events are first-class taxonomy members (`ARTIFACT_CREATED`, `ARTIFACT_UPDATED`, `SUBAGENT_COMPLETED`, all `SESSION_*`). A hook with no active workflow in `cwd` is a no-op.

The public `aidlc-audit.ts append` CLI is a diagnostic escape hatch, not the canonical emit path: it refuses the authority-bearing receipts in `CLI_PROTECTED_EVENT_TYPES` (`tools/aidlc-audit.ts`), which only their owning tool or hook may emit: `STAGE_COMPLETED`, `INTENT_DELETED`, `STATE_UPGRADED`, `STAGE_DEFINITION_CHANGED`, `SHARED_INPUT_AMENDED`, `STAGE_OUTPUT_AMENDED`, `SOURCE_WORK_NOT_FOUND`, `HUMAN_TURN`, `HOST_TURN`, `QUESTION_UNANSWERED`, `QUESTION_REPLIED`, `REQUEST_ROUTED`, `QUESTION_ASKED`, `QUESTION_SHOWN`, `GATE_APPROVED`, `GATE_REJECTED`, `QUESTION_ANSWERED`, `PLAN_APPROVAL_RECORDED`, `PLAN_APPROVAL_OVERRIDDEN`, `PLAN_APPROVAL_SKIPPED`, `REVIEW_REQUESTED`, `REVIEW_COMPLETED`, `PIPELINE_LINK_COMPLETED`, `ARTIFACT_REUSED`, `SWARM_STARTED`, `SWARM_UNIT_CONVERGED`, `SWARM_SOURCE_MERGED`, `MAIN_CHECKOUT_CHANGE_ALLOWED`, `SWARM_TAKEN_OVER`, `AUTONOMY_MODE_SET`, `UNIT_OWNERSHIP_SET`, `UNITS_ASSIGNED`, `UNIT_TAKEN_IN`, `UNIT_PUSHED`, `UNIT_GATE_RHYTHM_SET`, `LEAD_SIGN_OFF_SET`, `LEAD_HERE_SET`, `CONSTRUCTION_POLICY_SET`, `UNIT_STARTED`, `UNIT_PAUSED`, `UNIT_RESUMED`, `UNIT_COMPLETED`, `UNIT_SKIPPED`, `UNIT_MERGED`, `UNIT_SENT_BACK`, `UNIT_MERGE_TAKEN_BACK`, `DOCUMENT_INDEXED`, `DOCUMENT_UPDATED`, `DOCUMENT_REMOVED`, `BOLT_STARTED`, `BOLT_COMPLETED`, `BOLT_FAILED`, `AUDIT_FORKED`, `AUDIT_MERGED`, `STATE_FORKED`, `STATE_MERGED`, `WORKTREE_CREATED`, `WORKTREE_MERGED`, `WORKTREE_DISCARDED`, `SOURCE_COMMITTED`, `GUARD_POLICY_SET`, `CHANGE_CONTROL_SET`, `CHANGE_ACCEPTED`, `GUARD_RESTORED`, `GUARD_STOOD_ASIDE`, `SYSTEM_INSTALL_ALLOWED`, `ASKED_CHANGE_ALLOWED`, `SYSTEM_INSTALL_REQUESTED`, `UNIT_CHANGE_REQUESTED`, `CEREMONY_SET`. Field names must be printable single-line labels matching the audit field grammar; values have every line terminator escaped. `append-raw` likewise refuses a body carrying an `**Event**:` line naming a taxonomy event or an empty `**Event**:` line, and refuses line-breaking headings; the event readers take an `**Event**:` value from its own line only.

## Format Standards

- All timestamps: ISO 8601 format (YYYY-MM-DDTHH:MM:SSZ)
- Every entry's timestamp is stamped by the emitting tool or hook; nothing is hand-dated
- Tool-owned: agents never write a shard directly (a PreToolUse guard refuses it); every row arrives through the owning command
- Append-only: NEVER modify or delete existing entries
- No sensitive data (credentials, PII, secrets); the tool masks key, token and password shapes in every value as `[masked]`, the work's description included, and the whole message stays in the git-ignored message record
- Human decisions recorded verbatim: NEVER summarize

### Free-form note format (`append-raw`)

A note with no owning taxonomy event (an error worked around, a recovery, a
mid-workflow change request) uses this command input:

```bash
{{INVOKE}} engine audit append-raw 'Error: <brief>' '**Severity**: <level>\n**Description**: <what happened>\n**Resolution**: <action taken>'
```

Use `Recovery: <brief>` or `Change Request: <brief>` for those notes. Pass the
user's words verbatim and exclude credentials, PII, and secrets. The tool owns
formatting and timestamps; do not supply an Event or Timestamp field.

## Validation basis on `STAGE_COMPLETED`

Main-workflow `STAGE_COMPLETED` entries may include a compact schema-3 receipt:

```text
**Validation Basis**: {"schema":3,"graphContract":"sha256:...","projectType":"brownfield","inputs":[{"artifact":"code-summary","producer":"code-generation","required":true,"instanceCount":12,"presentCount":12,"structureHash":"sha256:...","contentHash":"sha256:..."}],"outputs":[...]}
```

The resolver first computes the concrete runtime artifact-instance set using
the Bolt DAG, unit kinds, `produces_kinds`, and canonical filename aliases. The
receipt then stores deterministic stage-level aggregate fingerprints rather
than every Unit/path row. Optional inputs are included only when at least one
instance was present when completion was reported. This is a report-time
snapshot: it does not prove which bytes the stage actually read. "Observed"
dependency means recorded in this receipt, not runtime read instrumentation;
changes before capture become the baseline and changes after capture are
detectable.

If receipt capture is unavailable, the owning completion tool still appends a
receipt-less `STAGE_COMPLETED` with `Validation Warning`. That completion is
untracked and advisory rather than a reason to abort the state transition.

The latest receipt remains useful as dependency evidence after a stage is
reopened, while only a completion in the current attempt counts as current
tracking for the stage itself. Earlier schemas and receipt-less completions fail
open until the stage completes with this schema. Schema 2 is deliberately
untracked because it cannot distinguish its old zero-instance resolution from
the stage-level zero-Unit resolution introduced with schema 3.

When only the stage itself changed after it finished (its graph contract, plus
any input or output it now reads or writes, or no longer does, or whose
`required` flag moved) and nothing of the person's work did, the stage is not
stale. Once the next step is spoken (it says so only when the stage now needs an
input it did not need), the engine appends a `STAGE_DEFINITION_CHANGED` row whose
`Validation Basis` is the stage's receipt for its new definition; it stands in
for the completion receipt until the stage starts again. A `SHARED_INPUT_AMENDED`
row does the same for a stage that used a shared input the owner of the plan
amended (`aidlc-unit.ts amend` at the lead's project, and a Unit's build taking the
amendment in).

When the only change since a stage finished is to its own documents' content,
and the approval it finished with names the person's latest message (no
message of theirs since, in any conversation on the work, and no decision
since that names another message or none), the stage is not stale under any
Guard Policy: the change was made in the turn that approved it. Once the next
step is spoken, which says nothing about it, the engine appends a
`STAGE_OUTPUT_AMENDED` row whose `Validation Basis` is the stage's receipt for
the files as they are; it stands in for the completion receipt like the row
above, so a later edit is compared with it. A change after the person's next
message, or with an approval that names no message, is stale as before.
