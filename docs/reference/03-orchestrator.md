# Orchestrator

Orchestration is split across two pieces. A deterministic **engine** (`aidlc-orchestrate.ts`, with exactly six subcommands: `next`, `continue`, `report`, `park`, `team-board`, and `wait`; `continue` is internal steering transport and `team-board` is the read-only Team Construction query, and `wait` is the bounded read-only wait for dispatched work) owns every between-stage decision - scope determination, stage routing, jump resolution, resume and init guards, gate status, and workflow completion - and emits a typed **directive** on each `next`. The **conductor** (`.claude/skills/aidlc/SKILL.md`, invoked via `/aidlc`) is a thin forwarding loop that acts on each directive - running the named stage, asking the human a question, fanning out a swarm - and reports stage-work outcomes with `report`. Engine ask answers instead follow their typed `next`, `command`, `claim`, or `execute-remedy` route; only a re-entry request to redo, jump, or start fresh uses a non-stage report (`report --result resumed`). SKILL.md is not the control plane: the routing decisions live in the engine and the compiled data it reads (`tools/data/stage-graph.json`, `tools/data/scope-grid.json`), while SKILL.md owns execution quality inside the move the engine names.

This chapter documents the workflow behaviour from the conductor's side — entry points, session management, scope-to-stage mapping, the stage execution and advancement protocol, and the deliberate deviations. For the engine internals — the `next`/`report` contract, the typed directive union, the conductor persona, plural skills, scope shape, and the swarm referee — see [Engine and Skill System](17-skill-system.md). For user-facing command usage, see the [User Guide -- CLI Commands](../guide/12-cli-commands.md).

> **Ownership note.** Throughout this chapter, the behaviours described (argument resolution, the plan question, jump validation, resume branching) are computed by the **engine** on each `next` and delivered to the conductor as a directive. Where older prose said "the orchestrator does X," read it as "the engine decides X and emits a directive; the conductor carries it out." The decision logic is deterministic tool code, never SKILL.md prose.

> **Path convention.** Each intent's state, audit trail, and intent-scoped
> artifacts live under its **record dir** —
> `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/`, written `<record>/` below.
> Reverse Engineering is the exception: its durable, per-repository outputs
> live at `aidlc/spaces/<active-space>/codekb/<repo>/`. The audit trail is a
> directory of per-clone shards under `<record>/audit/`, not a single file.

---

## Table of Contents

- [Entry Points](#entry-points)
- [Session Management](#session-management)
- [Scope-to-Stage Mapping](#scope-to-stage-mapping)
- [Stage Execution Engine](#stage-execution-engine)
- [Stage Advancement Protocol](#stage-advancement-protocol)
- [Task Tracking](#task-tracking)
- [Deliberate Deviations](#deliberate-deviations)
- [Error Handling](#error-handling)
- [Appendix A: Stage Graph Reference](#appendix-a-stage-graph-reference)
- [Appendix B: Hook Reference](#appendix-b-hook-reference)
- [Appendix C: Approval Gate Patterns](#appendix-c-approval-gate-patterns)

---

## Entry Points

The conductor passes `$ARGUMENTS` to the engine's first `next` verbatim, and never pre-parses them; on Claude Code, Codex, Kiro IDE and Kiro CLI on either engine that first call is `next --entry`, whatever they typed, with none of the person's words, and the engine reads their typed line from its own record (a Claude Code `/aidlc-<scope>`, `/aidlc-compose` or `/aidlc-init` shortcut's first call carries the shortcut's own arguments after `--entry`, and its typed line is read as the `/aidlc` line it stands for). The engine parses the flags and freeform text and resolves which of the invocation patterns below applies, emitting the matching directive. The patterns are engine-resolved inputs, not conductor-side branches.

### `/aidlc [scope]` -- Explicit Scope

When the argument matches one of the 11 known scopes (`enterprise`, `feature`, `mvp`, `poc`, `bugfix`, `refactor`, `infra`, `security-patch`, `classic`, `workshop`, `express`):

An explicitly named scope on a fresh workspace (no intent yet: no `aidlc-state.md` under `aidlc/spaces/*/intents/*/`) with a description **creates the first intent**: the engine's `next` emits a run-then-continue `print` directive naming `aidlc-utility.ts intent-create --scope <scope>` (threading any `--depth` / `--test-strategy` / `--project-type` / `--review` flags onto the named command); the conductor runs it and re-runs `next` to land on the first stage. Named with nothing after it, the scope is the person's pick with no work described yet (#2355): nothing is created, and the step is a turn-ending `print` whose narration asks them what to work on and whose message names the one command their answer runs, `next --scope <scope>` with the settings typed beside it and `-- <their words>` as one shell-safe argument, which is the creation print above. Both naming shapes, the bare positional (`/aidlc bugfix`) and the explicit flag (`/aidlc --scope bugfix`), read the same way. A scope name followed by a colon (`/aidlc bugfix: Fix duplicate todos`) names it the same way, even when the agent passes the whole request as one quoted argument; one quoted argument that only opens with a scope word and no colon stays the description, so the conductor gives a plan the person named its own argument. A plan word in its own argument with the request in one more (`next bugfix 'Fix duplicate todos'`, which is what the orchestrator skill asks the conductor for) is that naming and creates; a raw line of loose words after a plan word (`next bugfix Fix duplicate todos`, as a harness hands a typed line over) is their own sentence opening with a word that is also a plan's name, so it returns the reading step below instead of spending their first word. Describing what to build (`/aidlc "build the auth service"`) also creates. A bare `/aidlc` with no explicitly named scope and no description does NOT creation (an env- or default-resolved scope is not a creation signal); where no work is in progress in the space (no intent registry row, or only archived ones), it is the normal first step, so it is a turn-ending `print` whose narration asks them what to build and whose message has the agent run their answer as their request, and no `error` means no engine-error relay on that first step. When this chat holds something the person set for the piece of work they start next (a check off, a Guard Policy, a ceremony, or plan approval off, still within the hour: `switchKeptForNextWork`), the step is the same, and the line they were already told rides it. `/aidlc --resume` with no work, and work whose state file is gone (a registry row with no `aidlc-state.md`), emit the no-state error, directing the user to describe what to build or name a scope; the Kiro IDE Plan Approval recovery reads that error as failing closed.

1. Reads guardrails from `aidlc/spaces/<active-space>/memory/`.
2. Asks the user "What would you like to build?"
3. Determines stages to execute per the Scope-to-Stage Mapping.
4. Executes the Initialization phase (workspace-scaffold, workspace-detection, state-init) as a single deterministic `aidlc-utility intent-create` call. The welcome message is rendered at session start via `companyAnnouncements` in `settings.json`.
5. Creates stage-level tasks for all in-scope stages. The first stage is set to `in_progress`; the rest are `pending`. Stages not in scope get no task at all.
6. Begins the first post-initialization stage.

### `/aidlc [freeform]` -- the agent proposes the plan

When the argument is freeform text (not a known scope keyword):

1. Reads guardrails from `aidlc/spaces/<active-space>/memory/`.
2. Keeps the request as a question (`--request <8hex id>`) and returns a `print` for the agent: the request as written, every plan this install ships (its stage count for this project, whether its stages split the work into Units, what it is for, and the `keywords` hints its author wrote), and the two commands that answer it: `next --propose <plan> --request <id>` for the plan that fits what the person described, or `next --propose compose --request <id>` when no ready-made plan fits. Words on finished work (the selected workflow is finished, or nothing is selected in this chat and finished work is here) may instead ask to go back to one of its stages, so there the print opens with the person's words rather than calling them new work, names that work, and gives the way back beside the plans: `intent <record>` when it is not selected in this chat, then `next --stage <slug>` with `--unit <unit>` or `--every-unit` when they named Units. A question about that work (what it built, whether anything remains) is answered from `status` (`status --intent <record>` for the one piece when it is not selected in this chat; with several and none selected, `status` alone lists each), with no other command run. New work the person confirmed with `--new-intent` gets the plan step alone. No tool reads the request for meaning; the agent does. Settings typed with the request are stored on that question and ride the answer. Re-run with the same `--request <id>`, the step returns the same print with the same id.
3. `next --propose <plan> --request <id>` emits the typed `scope-confirm` ask naming the effective ceremony from the compiled grid and workspace scan: the plan, a request preview, stage count, approval gates, and the choice to confirm, change plan, or compose a tailored plan. The directive carries `response_route: "next"`, a `confirm_command` (`next --scope <plan> --request <id>`), a `compose_command`, and `scope_commands` (one row per valid scope with its `stages` count), so the person's yes runs the exact prebuilt command. Stage changes typed with the request (`--skip`/`--add`) ride `confirm_command` and every `scope_commands` row, each plan carrying those it can take (one it already makes is left off, so the command itself carries nothing creation refuses, and each count, the question's included, is the plan its command creates), and `compose_command`, whose front dispatch names them to the composer as the person's own change; `compose` takes a stage list only on that answer.
4. `next --propose compose --request <id>` emits the typed `compose-offer` ask with `response_route: "next"`, `compose_command`, and `scope_commands`; each `scope_commands` row carries its plan's `stages` count for this project ("15 stages", the stages after Initialization), counted the same way as the question, and, like the plan question's rows, the stage changes typed with the request that its plan can take.
5. `--propose` with a word outside the plan table is the value reading step naming the plans; `--propose` with no value, or without `--request`, is a `print` for the agent naming the command shape. None of these reaches the person.
6. On confirmation, the conductor runs the ask's complete shell-safe `next` command instead of calling `report`. Scope and compose commands carry `--request <8hex id>`, never the request text. For a different scope, it runs the `scope_commands` entry whose `scope` matches the chosen plan; a name with no entry is not a valid scope. The `new-work-routing` ask below carries no `scope_commands` when it proposes no plan: its separate-work answer picks the plan next. The engine resolves the id to the stored full description, which intent creation records as `Project` in `aidlc-state.md`. An answer that picks a plan (a scope, the tailored plan, or the question's own) runs only once a message of the person's is on record after the question was asked (their typed reply, or a question-box pick the harness forwards to the human-turn hook; a message keeps whole seconds, so one in the question's own second counts; a typed `/aidlc` line that only sets something is no reply): until then `next` creates nothing and returns a `print` telling the agent to show the question and end its turn, as a stage gate needs a reply after it was shown. The human presence check's switch and the person's own terminal lift the wait. With no message on record at all, it waits only while AI-DLC's hooks ran in the last five minutes and the prompt hook did not (the host skipped that hook for the person's message); otherwise there is nothing to tell by (a prompt hook whose store failed, hooks that are not running, an unattended driver) and the answer runs as before.
7. If the user overrides the proposed plan, uses the user's chosen scope instead.

The engine keeps a copy of each question's request as `{id, text, proposedScope, origin, askedAbout?, newWork?, composedFrom?, stateSha256?, settings?, approvedRequest?, proposal?, createdAt}` (`settings`, on a routing question, holds `{newWork, existingWork}`: the `next` flag tokens carried by its new-work answers and by its answers about existing work; on a request typed straight to a tailored plan, and on a report-only or task-less composition's entry, it holds only the `--depth` typed with it, which that plan's approval takes when its command names no depth and no depth was set in this chat after it; each token a flag name or a one-word value, a stage list joined by commas, checked on read; this includes the routing question asked about new work typed while a stage question is open, and an answer that arrives without its option's command, a reply naming the option or the plain `next --request <id>`, gets these settings from the question; `approvedRequest` is the id of the question whose answer the routing question stopped, such as a plan approval in a fresh clone: new work started from the routing question answers that request, so it starts once and words said at that question reach it, and every route carries on with that work once it exists. A `--skip`/`--add` typed with the request rides each plan's new-work answer as far as that plan can take it, as on the plan question, and the creation of a plan that cannot make one (a skip of a stage it leaves out or of an initialization stage, which always runs, an add of one it runs) leaves it off and says so once in its narration ("The classic plan already leaves out Deployment Pipeline."), as it says one the plan could make that the command it runs left off ("Deployment Pipeline runs in this work: the skip you typed with the request was left off. Say so to skip it."), never putting that one back, since a command with no list is also how the conductor says the person no longer wants it; an approved plan's, on a routing question that stopped its approval, ride only its own plan's new-work answers.) (`newWork` marks a question asked for new work through `next --new-intent`, so its answer starts that work instead of asking which existing record was meant; `proposal` says whether the request was put to the person: `true` for the plan proposal step's request, handed to the agent and never itself shown, so it is never the open plan question the person's next words are read against (the plan question proposed for it is its own copy), `false` for a request typed straight to a tailored plan, whose plan is shown; a copy saved before the field is read by its shape, so one with no plan and no root counts as never shown) in its own gitignored file under `aidlc/.aidlc-engine/sessions/questions/`, written once and rewritten only to mark it answered or replaced, so concurrent sessions in one clone never share or invalidate each other's asks; asking again is a new question with a new id, and the earlier one stays answerable. The copies follow the same operating-system permissions as the rest of the workspace, where the request lands anyway once work starts, and are reached through no symlinked path. The copy is removed once its answer starts work, and the other questions of the same request (the one it was derived from through `composedFrom` and the others derived from that root, such as the proposal step's question and the routing question beside it) are marked `answeredBy` that request: none of them meets the person's next words as a question still open, and a repeated answer by any of them carries on with that work. A new request saved while an earlier request's plan question still waits, with no work in the checkout, marks each waiting request `replacedBy` the new one (`newestRequestReplaces`): it no longer meets the person's next words as the open plan question, its own commands still answer it, and the person hears once `I've used your newer request: "<their words>".` When a request's answer starts work, every other plan question asked before that request and still unanswered is marked `replacedBy` it too, with or without work in the checkout (`retireRequest`): that work has overtaken it, so it no longer meets the person's next words as the open plan question or counts as another one beside a later plan question, and its own commands still answer it. Where `question-retention-days` has removed that request's first copy, none is marked, since nothing then tells which came before it. A routing question open when the conductor runs `next` with only the person's words, marked as their request (behind `--`, or through `--request-file`), is marked `replacedBy` the request those words become: it no longer meets their next words as the open routing question, even once that request has started work, and its own commands still answer it. An unanswered question is kept unless `question-retention-days` (or `AIDLC_QUESTION_RETENTION_DAYS`) sets a retention period, and a question whose copy is gone errors with a describe-the-work-again message; an id that names no question and no work started from one but a message the human-turn hook kept (the id its line gives the agent) hands that message's words on to `next` as one argument, as the agent hands words on, never the flags of a line typed with them. Intent creation builds the whole record before listing it: the folder, audit, and project description first, then the workflow state, which names the question as `Question Id`, and last the `intents.json` row, which records it as `request`. A retry that finds a finished record its start never listed (a start stopped between the two) lists that record instead of building another. A folder without `aidlc-state.md` is invisible to every record scan, so a start cut off before its state lands lists nothing and trying again creates the work (under the next free folder name). A repeated answer never creates work twice: `intent create` and `next` find the row carrying that question id, continue work still in flight (`Already started <record>, continuing it.`), and for archived or completed work ask first (`You already started this as <record>, which is archived. Start it again as new work?`), starting it again from that record's stored description on the scope it last ran on (a scope change records the new scope on its `intents.json` row). Late answers: a new-work question's start or new-plan answer acts as answered even after other work became active, starting the new work alongside it; a `new-work-routing` question is bound to the space and records (by folder and uuid) it named, and its `continue_command` and `compose_command` act only on one of those, asking the routing question again, with the scope the human confirmed, when another is selected. On a legacy flat-layout (pre-workspace) project, a question-backed creation refuses before anything moves and keeps the question answerable; the refusal names the one-time `intent create --scope <scope>` that moves the flat workflow into its own intent, after which the same command creates the request. Conductors do not read or rewrite these runtime files and must not substitute the preview for the full request.

If existing intents have no selected cursor and at least one record is selectable, pending work emits `new-work-routing` on every harness rather than dropping the request into a picker: a request in words gets it before any plan question, with the plan the agent proposed named in its separate-work answer (none named for a tailored plan, which is picked next), and a scope typed with the request or confirmed on a plan question gets it the same way. `new_work_description` holds the same preview of the request its question shows (at most 240 characters, its full words kept in the question's stored copy), `proposed_scope` preserves the confirmed scope, `available_intents` lists exact selectors, `response_route` is `next`, and `numbered_prose_question` provides the engine-authored numbered rendering (every ask carries one, built by `numberedProseQuestion` from its `choices`; the routing ask's is built at its emit site from its option order, and its `choices` carry the route commands, none for continue and reshape while a record must be picked first). The routes travel as fields, never inside the human-facing question: `new_intent_command` (separate new work with the proposed scope), `scope_commands` (the same for each valid scope, for a human-corrected scope), `compose_command` (reshape), `select_commands` (one complete `next --pick` command per selector, which selects that record and carries on with it in the same turn, or, when settings were typed with the request, one `next --continue --request <id> --record <selector>` per selector, which selects that record and then continues it with them), and `reshape_commands` (one per selector, which selects it and then reshapes it), all carrying the same question id; asked about an active workflow instead, the ask carries `continue_command` in place of `available_intents` and `select_commands`. A setting typed with the request rides these commands, so it lands on the work the person picks: the new-work commands create the work with it, review level and a raised Guard Policy included (a lowered Guard Policy rides the answers about existing work, which apply it there; it is never tried as a flag on the new work: the human-turn hook keeps the person's own words typed with the request for it, and the creation's `narration` says where it landed, `Guard Policy <value> for the new work (set by you).` when those words were kept for it; a check typed off with the request, `--guard.<fence> off`, rides the same way and is never part of the description, and its line is `The review freeze check is off for the new work (set by you).`; the words hold across any further question the engine asks on the way, because a question saved while another is being answered records that request's own root as `composedFrom`, and the person hears the first line, `The review freeze check is off for the work you are asking for (set by you).`, with the routing question itself; creation hands the lines this chat is still owed to the work it creates (`carryPendingPersonLines`), because selecting the new record would otherwise leave them keyed to the work the chat has left), `continue_command` applies it to the active work, and a reshape applies it through `config set` before composing. The question also keeps the settings as `settings` in its stored copy, so a reply that only names an option replays them. With work active, a setting typed with a new description, or a plan named in its own argument before one (`next bugfix 'Fix login'`), is asked about this way instead of changing the active work and dropping the description; a raw line of loose words after a plan word returns the reading step below first, so the plan word is never spent as a name the person did not choose. Continuation runs the chosen record's select command and follows its `print`; reshape runs the chosen record's `reshape_commands` entry, which selects that record and then reshapes it without stopping in between. A reply that only names one of this question's options (its label, its numbered line as rendered, or a bare `1`-`3`, under the same rules as below) answers it from any chat on this work and, for a question that stopped an approval, until that approved request has started work. Option 2 runs `new_intent_command` whatever happened to the listed records, since new work acts on none of them, so on the follow-up to a plan approved in a fresh clone it creates the approved plan. Options 1 and 3 keep the person's route while none is selected, and act only on the records the question listed that are still there with the same name and uuid (their progress never matters, so work moving on in another chat changes nothing): when the question listed one record, they run its select or reshape command; when it listed more, the engine returns an `intent-pick` ask that asks only which piece of work, each choice carrying that record's own select or reshape command. With none of the listed records left, or work selected since, options 1 and 3 run the question's own late answer (`--continue` or `compose --request <id>`), which acts on the listed work selected now or asks again about the work there is, with the request kept. Without pending work, the engine emits `intent-pick`: choose the `select_commands` entry whose `selector` matches the selected `available_intents` value and execute its `command` verbatim, never interpolate the selector into a command. That command (`next --pick <record>`) selects the record and carries on with it, so picking work up takes one answer. When the reading step for unselected work kept this chat's latest message for that record, the step after the switch is `next --request-file <file>` instead of a bare `next`, the file one of its own in `aidlc/.aidlc-engine/request-text/` holding the words exactly as kept (so no shell on the way changes a line break or a character cmd.exe reads), and the words typed before the pick get that work's own reading (a gate's or a question's own rules still decide whether they answer it); parked work keeps `next --resume`, with the same file after it, so the words are read once the resume has unparked it, and a later message of theirs, such as their answer to the pick question, keeps the bare `next` (or the bare `next --resume` for parked work). Words the agent adds after the record name, or the reading step's `--request <id>`, change nothing; any other flag there is refused, naming the pick question's own command. The question asks the person, naming the work when there is one piece ("Carry on with `<name>`, or not now?"), and the agent shows it and waits for their answer, so not now stays a choice.

Words that only ask for the work to go on (`carry on`, `proceed`, `keep going`, however the person says it) are read by the agent, never by a word list in the engine: `next` with words alone returns the `print` described below, which names a bare `next` as the command for that reading, and the agent runs it, so the work goes on exactly as a bare `next` carries it on (through the unpark print when the work was parked and the person is back). Over a pause the person asked for themselves (`Parked By: person`), a plain message of theirs (not an `/aidlc` line) gets one `print` before any of these readings: the work stays paused, and the agent reads their words; when they ask to pick the work back up or answer a question the work has open, it runs the resume the print names (`next --resume` with their words in a request file), which lifts the park first and brings their words to that reading; otherwise what they ask for is done as they asked, outside the paused work. With work here but none selected (a teammate's clone, a chat that has not joined the work), words alone get a `print` of the same shape first: it names the pieces of work, a bare `next` (which asks which piece to pick up) for words that only ask to go on, `next --pick <name>` (the pick question's own answer: select that piece and carry on with it) for words that name exactly one piece and ask for it to go on or that ask something of one piece only (answer what it asks, redo or jump to a stage in it, start it fresh, or change it), `intent switch <name>` for words that only name one piece, and `next --request <id>` for anything else, which brings the kept words back as the request they may be (the `new-work-routing` ask above), so nothing is offered as new work before the agent has read the words; where finished work is here too, the print also names it and the way back to one of its stages (`intent <record>`, then `next --stage <stage slug>`). The bare `next` after that print is not read as the person's `/aidlc` line a second time: the step that kept the words as a routing question marks that message as read, by its id (`saveReadingQuestion` in `aidlc-orchestrate.ts`), and the read that takes the person's own line skips a marked message. In team mode (`Unit Ownership: team`) words alone get the same re-entry reading, the typed re-entry report (`report --result resumed --choice <redo|jump|fresh>`) beside the bare `next` and `next --request <id>`, on the lead's main as in a checkout that claimed a Unit. In a checkout that claimed a Unit its redo and jump reopen only that Unit's own stages (`claimedCheckoutMove`), a redo that names no Unit is the claimed Unit's, and once the record has moved on past the Unit's stages a redo that names no stage is the Unit's last stage. A redo of the Unit's own step (the one its walk is on, or with every step done its last), through that reading or the recovery question's reopen the person picked, is the solo walk's redo (`unitMajorRedo`): `jump reopen --via redo`, recorded as a redo, and the step started again. `/aidlc --stage` on one of the Unit's stages keeps the solo walk's moves: the step the Unit is on carries on where it stopped, and a stage it finished is reopened as a jump back.

Freeform prose passed to `next` while a workflow is active gets the same `new-work-routing` ask, with two exceptions. While a routing question is open (the question stored most recently, asked with options about work that is as it was then, with nothing started from it, no words passed on as a request beside it, and no question logged since), prose passed to `next` runs no option, a bare `2` or a label included: `next` returns a `print` naming each of the question's answers with its own command, as the ask supplied it (`continue_command`, `new_intent_command`, `compose_command`, or with several records listed each record's select or reshape command), with each other plan's `scope_commands` row after `new_intent_command` when the question named a plan, for a person who names another in their reply, each reshape command followed by `-- '<their words>'` because the composer works without the person's chat and its task then says what they answered, and `next -- '<their words>'` for words about something else; the conductor reads the reply against the question it showed and runs the command for the person's choice, asking them once when it cannot tell. The continue and reshape commands still act only on the work the question named and ask again otherwise. When the current `[-]` stage has a question the person has not answered (the `DECISION_RECORDED` pairing the Stop hook reads, read the same way: under autonomous Construction too while a person is there, and only a checkpoint question for an unattended driver, `AIDLC_UNATTENDED=1`), the engine cannot tell an answer from new work, so it returns a `print` with a command for each reading: the question's answer command (`log answer`, for a question with choices naming them and asking for the one the conductor read, or for the reply itself where no hook keeps the person's words or other questions wait on the same reply; with the verification command's or a Construction policy question's own flags and the setter an approval runs, the summary confirmation's own flags with the questions file whose `[Answer]:` line takes the choice first, or the Unit or batch checkpoint's own approve or reject command, naming that Unit or batch), or `next --request <id>`, which asks where the work belongs using the person's words kept as a question copy. The conductor reads which it is and asks the person when it cannot tell. The engine's own code plan question is read the same way, before the stage question, in any chat it was shown in as it stands (the chat it was asked in, one it was shown again in, a resume of either: a `QUESTION_SHOWN` or asking row of its id names the chat since it last changed what it shows, `shownHere` in `aidlc-questions.ts`): while it waits, prose gets a `print` naming its `log answer --stage code-generation --checkpoint plan-approval` step (while the person edits the plan files, `next` once they say they are done) or `next --request <id>`; in a chat the record shows was not shown it as it stands (a new chat), the `print` names bare `next` in place of the answer step, beside the same skip, status and request readings, and the words of that message are taken back from the question's kept replies, so the bare `next` shows the question there (writing that chat's `QUESTION_SHOWN`) and the pick made with it on screen records; a question with no id on record gets the first `print`; once every plan it asks about is answered and nothing is built yet, prose gets a `print` to read the reply: when it changes the recorded answer, the `log answer` step that records the later choice (`Approve Plan`; `I'll edit the files`, which starts edit mode at once; or `Review the plan`, which brings the question back before anything is built), the edit only once the person has replied after the recorded answer, then bare `next`; otherwise bare `next`, which carries out the recorded choice. The engine's recovery question (a guard refused and asked which way to go on) is read the same way, after the stage question and before the gate, once it holds the person's reply and no choice is recorded on it, while no question of the stage waits on them (a choice that asks its own, such as confirming the summary again, owns the replies to it): prose gets a `print` naming each of its choices with its `log answer --checkpoint guard-recovery --details <op>` command, `next --skip <stage>`, or `next --request <id>`. When the person answers the routing question that request asks with "part of that work" and the work waits on the recovery question, their words are kept as their reply to it, and `next` returns a `print` saying they answer it, with the same commands, instead of asking it afresh. Prose while the current stage waits at its approval gate gets a `print` naming the gate's `report --result approved` and `report --result rejected` steps, or `next --request <id>`; in a chat the record shows was not shown the gate as it stands (read against the gate's latest `STAGE_AWAITING_APPROVAL` question, the id the gate shown again records), bare `next` takes the place of the approved step, so the gate is shown there before an approval from that chat. Each of these readings (the code plan question, the stage's question, the recovery question and the gate) also names the read-only `status` for a question about the work (where it stands, which stage comes next, how much remains) typed alone, with no other command run, so nothing is recorded and the question or gate stays open; words with a setting typed beside them get the reading as before, so the setting rides the request reading. Neither the question's audit text nor the reply rides the directive. A bare re-entry (`/aidlc` alone, or `--resume`) while the current stage has such a question that the step `next` would return does not name (one logged with no checkpoint and not held in the stage's questions file with a blank answer, the verification command, a Construction policy question a record carries, or the summary confirmation) returns a `print` that ends the turn: the question's recorded text, verbatim, and its choices, to show again (the verification command with the command it asks about, the summary confirmation with the summary of the answers in the questions file its row names), with the same answer command. The question is the whole step, so the pick-up line does not ride it. A bare `next` (no flag, no words) returns the same `print` in a chat the record shows was not shown that question as it stands (`shownHere` in `aidlc-questions.ts`) and that has no reply of the person's since it was asked, such as the first one after the pick question's answer in a teammate's clone, when the step carries the question's own id; its `QUESTION_SHOWN` then names that chat, so the chat's next bare `next` goes on with the stage. After a reply of theirs in that chat, the bare `next` is the work in hand. A question the chat must register first (a protected question this clone does not hold) keeps the step a bare `next` had. A Unit or batch checkpoint's approval, and a question in the questions file such as a guided batch, come back through their own step.

When the current stage has such a question and the person has already replied in plain words (their message is this chat's latest, with nothing recorded after it but the session rows the host writes as a chat starts, resumes, compacts or ends), a bare `next` or the agent's `--resume` reads that reply as `next -- '<their words>'` does, once, instead of showing the question again or handing the stage back with their answer dropped: a new chat that never saw the question asked keeps their answer. Plain words with no question open are not read this way, and neither are words beside a plan the agent names (`next --scope <plan>`, its reading of a switch), which keep that plan's step.

Prose typed with a `--scope` that differs from the workflow's gets the same `new-work-routing` ask, never a bare scope change that would drop the words. Its separate-work option comes first and starts the described work with that scope; its continue option, second, reads as changing the workflow to that scope, and its `continue_command` carries the `--scope`, so that answer changes the scope. A bare number or the option's label reads against that order, and only the continue answer carries the scope. A differing `--scope` with no words still changes scope at once (on finished work that the new scope extends past its last stage, the print says to re-run `next` rather than stop: the change reopens the work at the first added stage, and `next` and the tool decide that with one shared predicate), except one the agent sends alone, not typed on the person's own line (`settingTheirs`), while the plan question for a separate request is the question on top of the work: that gets one reading step naming the question's own command for the plan, which starts that request, and the same `--scope` again, which then changes scope at once, as the step marks their line read. One typed with stage changes (`--skip`, `--add`) keeps their path: the stages named change the open work's plan, with the scope.

Freeform words alone over active work (nothing `next` reads as a flag, scope, verb or noun, and no open question or approval gate they could answer) get a `print` naming a bare `next` (for words that only ask for the work to go on, such as "carry on" or "proceed"), in Construction with no such choice on record also `bolt set-autonomy --mode autonomous --message <id>` with the id of their message, run before that `next` (for words that ask to go on without stopping for their approvals, such as "continue automatically"; that they will be away is not such a request; not in team mode), the read-only `status` with no other command (for a question about the work: where it stands, which stage comes next, how much remains), the typed re-entry report (`report --result resumed --choice <redo|jump|fresh>`, for words such as "take me back to requirements analysis") or `next --request <id>` (also when the conductor cannot tell), which asks the `new-work-routing` question with the words kept, so a redo, jump, or start-fresh request typed with `/aidlc` itself is that request; words with a setting typed beside them are asked about with it.

`next` takes no answer flag, and one rule covers every flag-shaped token it does
not take, wherever it sits on the line, save a lone one in a project a newer
release set up (see "When the work was set up with a newer AI-DLC" below). Such a token is either an argument the
agent sent to the wrong command (`--choice`, `--details`, `--result`, this chat's
`--session`), a name the person misspelt (`--plan-aprroval`, `--review-freeze`
without its `guard.` prefix), or a flag they are asking to have built (`add a
--verbose flag`); where it sits says nothing about which, and only the agent can
read that. `next` cannot take the line whole in any of those cases, so it takes
nothing from it and returns a `print` naming the token and the value it took,
with no `narration`: nothing reaches the person, no new-work question is asked
about words they may never have typed, no question copy is stored and nothing is
recorded. The print names each reading the agent chooses between: run `next`
again with only the person's words, or with `--` before their words word for
word, which keeps every token of theirs, or with the flag `next` takes and their
words; and it asks them once in plain words when it cannot tell. With the Plan
Approval question open that question's answer command, `log answer --stage
code-generation --checkpoint plan-approval --details '<their choice>'` then bare
`next`, is named as one more reading, never as the only one; the existing answer
owner still requires the person's reply. Two things mark a token as the person's
and keep it whole: the `--` delimiter, and one quoted argument that holds a whole
request (`--help flag for the reverser`).

Three ways to read the line, decided once. `readNextLine` (`aidlc-lib.ts`) answers
which, and every seam that runs before an agent sees the line reads the same
answer (`classifyTerminalCommand` and `isReadOnlyNextArgv`, which the Kiro CLI
verb intercept and pre-dispatch, the Kiro IDE terminal seam and the Copilot
claim gate all consult), so nothing acts off-band on a line the engine would
hand to the agent. Which token is a flag, which is a flag's value and which is
the person's is decided once as well: `readNextTokens` reads only the tokens in
front of the `--` mark, so neither the mark nor a word behind it is ever a flag
or a flag's value. `parseNextFlags` takes its flags from it, and the Copilot
claim and the Plan Approval guard ask `nextLineFlags` which flags a line
carries; the orchestrator's own `--project-dir`
and attempt id are taken off the line by `readOrchestratorLauncherOptions`, the
reading the engine's `main()` uses and hooks such as the Copilot claim and the
Stop hook share. **Exact**: every token read under the grammar, with any free
words marked as theirs (the `--` delimiter, or a plan named with a colon); it
acts as it always has. A Unit command is exact by its shape (`unitCommandArgv`,
`aidlc-command.ts`): `unit`, one of the Unit verbs, and at most the one Unit
name that verb takes, as the Unit tool reads the rest (`unit pin alpha`, `unit
land alpha --step git`, or the same line as one argument, quotes included, as
Kiro IDE hands it over); `next` names that command for the agent to run, and no
seam runs it off-band. A gate's `--user-input` words go in a request file the
gate reads (`--request-file`), as a next step's words do. Any other line that opens with `unit` (`unit tests for
the parser`, `unit pin alpha -- why first`, `unit` alone, `unit help`, a
misspelt verb) is their words, with no refusal naming the verbs as the `plugin`
and `knowledge` nouns give. **Words**: nothing on the line was read, so it is a
request. **A reading step** otherwise: the `print` above, with no `narration`,
naming each reading as a command to run, and nothing created, switched, jumped,
dropped or refused before the agent has read it. Four lines reach it besides an
untaken token:

- a flag `next` does take, with a value its own table does not hold
  (`--plan-approval off.`, `--depth banana`): the print names the words that
  table holds, so the person's `off` is one re-run away instead of a refused
  turn;
- a leading `plugin` or `knowledge` noun with two or more words of theirs after
  it (`plugin is confusing`). One word after a noun is a verb or a name, however
  it is spelt, and keeps that noun's own refusal naming its verbs;
- the person's own sentence opening with a word that is also a plan's name, in
  either form a harness hands it over: as tokens (`bugfix Fix duplicate todos`)
  or as one argument (`classic car rental website`). A plan named in its own
  argument with the request quoted into one more (`next classic 'Build a notes
  app'`, which is what the orchestrator skill asks the conductor for) and a plan
  named with a colon are readings already made, and act. No count of words
  decides it: a plan's name and one more word is the same reading step in one
  argument or in two (`feature flags` passed through as typed is the same two
  arguments as a plan read with a one-word request). The step names the guide's
  own form (`/aidlc <plan> <the task>`): a rest that reads as the task for that
  plan carries on with the plan, a line that reads as one phrase is their words,
  and the agent asks once only when it reads both ways;
- a reply typed while the engine's own plan question is open and nothing has
  been started from it: the print names that question's own commands, so "yes"
  after the offer answers it instead of becoming work called "yes". Words behind
  the `--` delimiter are already marked as a request and never come back here.

A workspace noun with a word that names no record keeps its own step, which
lists that noun's verbs and the records there; with a sentence of theirs after
the name it also names the way to keep every word of it.

In a solo unit-major walk, a Unit's work, its summary confirmation and its checkpoint (the learnings question and the checkpoint approval) run ahead of Current Stage and log their questions under the stage `next` directs (a checkpoint under the block's last stage). Prose then reads that stage's open question by the Stop hook's same rule, so an answer typed in a new chat, after the one that asked ended, reaches the question it answers instead of the new-work routing ask. Once a Unit's approval was asked, its checkpoint step no longer lists `learnings`, so a new chat that runs the step again goes straight to the approval question.

### `/aidlc compose` -- The Adaptive Composer

The compose surfaces (a leading `compose` verb, `--new-scope`, or `--report <path>`) make the engine emit a composer-dispatch `print` instead of a scope confirm. The conductor's instructions for this flow (the dispatch, the proposal gate, and what approval runs) live in `composer.md` beside the orchestrator `SKILL.md`, and the print names that file, so the agent reads it only when a plan is composed. The verb is deliberately NOT a workspace verb (workspace verbs are terminal utility commands the Kiro seam runs off-band, except a name that is no record, or words after a name, which go to the conductor to read; compose is workflow work the conductor dispatches). Two modes split on the state file:

1. **Front / report (no workflow yet):** the conductor dispatches `aidlc-composer-agent`, which runs the read-only `detect --json` scan, estimates the five implementation-entropy components (CodeKB MCP evidence when configured, the workspace scan otherwise), and returns a structured proposal (`mode matched|custom`, a required nonblank `creationDescription`, an `ars` block with the component scores and evidence method, `arsRationale`, the grid, the five `scopeSettings` (`sensors`, `learnings`, `summary_confirmation`, `plan_approval`, `review_cap`) with a one-line rationale, per-SKIP rationale, a `summary` copied verbatim from the validator, plus two pre-rendered markdown tables: ARS scores with bands, and per-stage decisions with reasoning) validated by `aidlc-graph.ts validate-grid`. Validation requires the exact compiled stage set and returns the grid's stage/gate/per-unit `summary` plus `nearest_stock`, checks the settings against the words the scope loader accepts (echoed as `scope_settings`, with `summary.off` naming what they switch off), and on the composer's final `--matched <stock-scope>` run rejects a grid that differs from that stock scope or a Guard Policy it cannot apply, echoing the `creation_settings` that apply the remaining settings to this piece of work; a final `--custom` run picks the stock scope the plan runs on (the nearest whose Guard Policy default is the proposal's or lower, any for `strict`, and never one with a walking skeleton or a test strategy other than the plan's depth, which the gate does not show; for a new project it prefers one meant for new work over a scope marked `existing_code: true` whenever one qualifies, so new work is not labelled a fix) and echoes it as `base_scope` with `plan_changes` and `creation_settings` against it, plus `creation_depth` when the proposal's required `depth` differs from that scope's, and `summary.skipped_inputs` when the plan drops a stage that scope runs (the same stages creation records as skipped) or its own changes leave a kept stage without a required input that scope does not leave out by design, with `summary.skipped_note`, the one line naming every one that the conductor says once on the offer (the tables stay on request); on Claude Code the plan question's box also shows it under the question, so a person can read it twice. Every run without `--matched` also echoes `custom_start`, the `classic` scope's Guard Policy and settings, which a custom proposal starts from whichever stock scope it runs on, and every run echoes `matched_start`, the depth, Guard Policy and settings of the stock scope a matched proposal carries (the one `--matched` names, else `nearest_stock[0]`), which a matched proposal starts from. Neither route writes a scope file. Composer-authored scopes are excluded from the ranking, and missing or extra keys count as differences. The composer routes matched-vs-custom solely on the final proposal's `nearest_stock[0].diff <= 2`; the mechanical ARS screen distance is advisory. When it adopts a stock grid it revalidates that final grid, replaces the summary/distance, and rebuilds every affected decision-table row before returning. The conductor never re-derives the verdict. It renders the approve/edit/reject gate as a short offer: a plain recommendation and the validator's numbers in plain words ("Plan: poc, 5 stages, 5 approval questions, minimal depth (the least detail in each document)", from its `shown` and `gates` counts, the stages after Initialization, and from its `depth`; the depth and its words are left out when the person set a depth themselves), with a Scope settings row the human can flip before approving. The composer's stage-decision table and its ARS score table (under "Scoring detail (advisory)") are shown verbatim when the person asks for them. An edit to a matched stock grid, or one that lowers its Guard Policy, converts the revised proposal to custom and repeats validation/table rendering, because matched approval creates the stock plan. On approve AI-DLC creates the workflow directly for a stock match; for a custom plan, it creates the workflow on `base_scope` with `intent create --skip <slugs> --add <slugs>` (and `--depth` from `creation_depth`, and `--plan-name` with the composer's `scopeName`), which writes the plan as the state file's EXECUTE/SKIP suffixes (the override channel recompose uses) and records `Plan: <name>`, the name the gate showed (`tailored plan` without one), never the scope it runs on; no scope file is written, so composing never grows the scope library. A custom gate also offers "Approve and save as scope": the conductor passes `--save-as <name>` with the creation flags, and the creation runs the save of the utility's `scope-save` handler, which writes the running work's plan as the durable record `aidlc/scopes/<name>.md` and compiles its projection, so the scope survives an engine reinstall and resolves at once in this harness, and in another at its next `graph compile` (see [Where a saved scope is stored](../guide/05-scopes-and-depth.md#where-a-saved-scope-is-stored)). `scope save --name <name>` runs that save whenever the person asks later. The skeleton-gate anchor, `firstPlannedStageOfPhase("construction", scope, state)`, reads those suffixes, so a composed plan's first Construction stage is its Bolt-1 gate. Task-backed composition copies the original task into `creationDescription` verbatim. When a front request is too long for the dispatch to carry in one print (a pasted spec of some 25,000 characters used to make the step too large for the host to show), the dispatch names the request's stored copy (its question's file under `aidlc/.aidlc-engine/sessions/questions/`) and the composer reads the request from it; `creationDescription` is then a short description of the work in the composer's own words, because the plan's creation reads the original text from that same copy. A request that fits rides in the dispatch, and an in-flight reshape, which stores no copy, always carries its words in the step. Report-only and task-less composition derives `creationDescription` from the approved report/plan. Task-backed creation follows the dispatch's `--request <id>` command, preserving the stored request without shell interpolation. Report-only/task-less dispatches carry a `--request <id>` too, naming a `compose` entry that holds no text: creation passes that id and the approved description after the literal `--` delimiter as one POSIX-single-quoted argv value, and the engine saves the description as the front request this work answers, with `composedFrom` naming the entry, then removes the entry, so a plan-approval skip said at that gate reaches this work and no other; a later request replaces the entry, and the engine refuses it after that; never run scope-only creation. The front dispatch also opens a score record for its request beside the proposal file (`composer-scores.json`); the composer's `graph ars` fills it with the five scores and its `--method`, and creation for that request, or the request it was composed from, writes them on `WORKFLOW_STARTED` as `ARS Scores` and `ARS Method` when the plan it creates is the grid the composer last validated, then removes the record. The composer's last passing `--matched` or `--custom` run keeps its plan in the same record (the scope it runs on, its stage changes, and the `--project-type` the run was given), and the creation print for that request on that scope carries those stage changes in place of the `--skip`/`--add` typed with it, so a list retyped by hand on Approve never drops or adds a stage; a creation with no list (the plain scope picked after a Reject), on another scope, or for other work keeps what was typed. The record keeps the plan's `creation_depth`, `creation_settings` and a Guard Policy above that scope's default too, and the creation print of a custom plan approved with its list fills each of them the command left out: a value typed with the command stays (it may be the person's own word at Approve), and so does a setting the person asked for in this chat before the work existed, which `intent create` applies from their words, and a depth typed with the request, which comes from the request's record before the plan's; when the person also set a depth in this chat for that request, the later word is the one created, by the times the two records keep (the `createdAt` of the request's root question and the setter's record), so one set after the request is left for `intent create`. A matched plan's settings stay as typed. When the plan created is the one the composer validated (those stage changes, or a matched plan with none), the person typed no `--project-type`, the kept type is not the one the scan found when the dispatch opened the record (which the record keeps too; the composer plans on the scan's type unless the person said otherwise), and the scan at creation reads the folder as the other type, the print also carries `--project-type <the kept type>`, so a plan composed for existing code in a folder whose code the scan does not see keeps its Reverse Engineering and the count the gate showed. Anything else (another plan, other work, a missing proposal, an in-flight compose) records nothing.

2. **In-flight (workflow running):** the composer re-estimates the entropy components from what completed stages actually resolved and returns `mode: in-flight` with the current scope, the preserved full effective grid, and exact `changes.skip` / `changes.add` arrays for PENDING, ahead-of-cursor stages. It never adopts a nearby stock grid, changes scope/depth, or rewrites completed/in-progress/skipped actions; both stock-distance lists are advisory in this branch. Each flip's rationale names the completed-stage evidence that moved the score, and validation runs `--strict` so a starved flip is caught before the gate. The engine publishes this compose step as the open question (not while a running swarm batch is the step on record, which stays), so the Stop hook lets the turn end at the gate as at a stage gate, and the question stays open until a `next` names another step or the plan changes; on approve the conductor passes those exact arrays to `aidlc-utility.ts recompose [--skip <slug,...>] [--add <slug,...>]` (omitting empty lists; repeated flags accumulate), which flips the plan suffixes under the audit lock, strict-validates against new starvation, rebuilds the derived fields, and emits `RECOMPOSED`; run while the question is open, its output ends with the step after: run `next`, so the work carries on in the same turn from where it stands. A Reject, or a proposal with nothing to change, ends with `next` too, and a settings-only approval runs `next` with the matching flags, whose step names the setter and then `next`. When the approval also covers settings, the same command carries them as `--sensors`, `--learnings`, `--summary-confirmation`, or `--review` and applies them in the one state write. No scope registry file is written. `--doctor` reports an open compose question as an advisory pass, and names the file an earlier version had the conductor write for it, which nothing reads now, as safe to delete. Under autonomous Construction `recompose` takes the person's own request as a scope change does, and the work keeps running automatically; a change with no request of theirs on record, or one an unattended driver (`AIDLC_UNATTENDED=1`) runs, is refused, naming `set-autonomy --mode gated`. Detection is chat-first: the conductor's pre-forward judgment step (the same one that spots new-work) classifies an open-ended plain-chat reshape request ("what else can we cut?") and routes it as `next compose '<their words>'` rather than forwarding it verbatim (a verbatim forward would fall through to Branch 10 and run the current stage). A reshape the conductor reads as adding, splitting or dropping a Unit carries `--unit-plan` (`next compose --unit-plan '<their words>'`): once the work is past Units Generation (the jump resolver says a jump there goes backward) on a checkout that is not a team's clone (a participant marker or a claimed Unit's stamp), no composer runs and `next` returns `ask_type: unit-plan-change` (response route `command`, `unitPlanChangeAsk`), whose first choice, **Go back to Units Generation**, runs `next --stage units-generation` and whose second, **Run it as separate work**, runs `next --new-intent` with their words in a request file; anywhere else the flag changes nothing and the composer runs as above. When the person names the stages to skip or add in their own words (never text inside a pasted document), the conductor runs `next --skip` / `--add` instead, which recomposes at once with no gate and names the undo; the verb still rejects frozen/behind-cursor/skeleton-gate flips (and, under autonomous Construction, a change with no request of the person's on record) no matter who calls it, other than Reverse Engineering's before Construction starts (a skip while `next` would still run it, and on a Brownfield workspace the add that puts it back), and starved flips unless they are the person's own named skip (the step passes `--reason 'the person asked to skip it'`, and `--message <id>` for the message they asked in when it holds their words and nothing has run since, so the row's Reason keeps those words after it) or the put back of a stage this work skipped (the undo the step names, the person's own `--add` of it later, or a jump to it). Two things keep an approval and a skip typed in one message to one step each: a named stage that has already started (the current stage, Active, Revising, or waiting at its own approval question, of any `execution` kind) is skipped where it stands through `report --stage <slug> --result skipped --reason 'the person asked to skip it'` (with the same `--message <id>`, so the `STAGE_SKIPPED` row's Reason keeps their words too), after the other flips (that reason is the engine's own token, and it is what lets `report` take a stage that is not `execution: CONDITIONAL`), and the step tells the agent to re-run `next` so the work goes on; and at an open gate the step hands the agent the gate's `report` for the answer the person's message gave (approve or a change request) before it stops, so the approval is recorded and the next stage is picked from the changed plan. The one line the person reads names the stages, not their slugs, and the way back (the opposite flip, or `--stage <slug> --single` for a stage skipped where it stood). Over finished work (`Status: Completed`) its own plan takes no more stages, so `compose` dispatches no composer: `next` names the plans that reopen the work after its last stage, each with the stages it runs (the scope change, which keeps what is done), and the plan the person picks runs as `next --scope <plan>`; `recompose` over finished work refuses naming the same plans for the stages it was asked to add.

A `--skip`/`--add` list typed with the creation of a front-composed plan that is not the plan the composer kept for that request (a change the person asked for at the gate and typed into creation, or an Approve retyped by hand) creates nothing: `next` names the plan the gate showed and both ways on, the composer again for the change, and for an Approve the plan's own approval command (that plan's lists, depth, settings and Guard Policy from the record, the depth typed with the request in place of the plan's unless a depth set in this chat since is the later word, to which the agent adds any setting the person asked for in their own words, the other flags typed with it, the same `--request`, and for a report-only entry its description after `--`, before the entry is spent), so a change asked for at the gate reaches the composer and an Approve creates the plan the gate showed. A list read back from the request's stored settings is not typed there and creates as before.

The plan the gate showed is the one the composer kept before the person's last message on record: the record keeps the time each plan was kept, and a different plan validated later keeps the one before it. A plan kept after that message (a composer run again on the Approve turn because the one that offered the plan is gone, as `codex exec resume` leaves it, or in a new chat) creates nothing when it is typed into creation: `next` names the plan kept before the message and its own approval command (that plan's stages, depth, settings and Guard Policy from the record, the depth typed with the request in place of the plan's unless a depth set in this chat since is the later word, to which the agent adds any setting the person asked for in their own words), for the agent that showed that plan and read an approval, and otherwise has the agent show the new plan with its gate and end the turn, so the person's next reply creates it. A later plan typed with the shown plan's stages but other depth or settings gets the same step once; after it, a creation with those stages is created as typed. A creation for that request on another scope than the plan shown (an Approve the agent rebuilt itself on a base it guessed) gets the shown plan's approval command once too, with the composer again for a change; that approval's creation carries the project type the plan was worked out for, and the same command run again is created as typed, for a person who turned the plan down and picked another plan, whose commands on the plan offer carry the same `--request`. With no plan kept before the message, an agent that worked the plan out again says so in one line first. With no message of the person's on record at all, an unattended run, a command at the person's own terminal, or the presence check off, the plan kept last is the plan shown, as before.

### `/aidlc --status` -- Progress Check

Read-only command that inspects the current workflow without advancing it:

1. Reads the active intent's `aidlc-state.md` (under `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/`).
2. Displays: current phase, current stage, completion percentage, pending decisions, and active agent.
3. Prints that report and stops; it runs no phase boundary check.
4. Does NOT advance the workflow -- strictly read-only.

### `/aidlc --stage <id>` / `/aidlc --phase <name>` -- Jump to Stage/Phase

Jumps directly to a specific stage or phase. Supports both forward and backward jumps. The engine resolves the target, validates scope membership, and computes the jump direction. Over running work it then runs `aidlc-jump.ts execute` itself and routes on from the state the jump wrote, so the same `next` returns the step the jump lands on, with the jump's own line (where the work moved, and the way back) said with it (in its `change_notices`, or, for a jump back in a chat, ahead of its `narration`; on Claude Code's interactive CLI the shell hook shows a forward move's line under that `next` instead); a refusal from the jump comes back as that `next`'s `error`. It names `aidlc-jump.ts execute` in a run-then-continue `print` instead, for the conductor to run before re-running `next`, in four cases: Code Generation is the step on record (the plan-approval guard judges a jump there at that command; see [Plan-Approval Guard Hook](06-hooks-and-tools.md#plan-approval-guard-hook)), a Stop-hook or route-check probe (which never moves the work), a target the plan skips (put back on the plan first, step 3), and a solo unit-major jump that moves only the Unit in flight on, which has steps and a line around it (step 4). The conductor never resolves or validates the jump itself. The numbered steps below describe what the jump computation (engine + tool) performs.

To preview a forward jump, run `aidlc engine jump resolve --stage <slug>`. Its `affected_stages` lists the stages the jump would mark skipped, including the current stage if it is still in progress. When a jump means Unit checkpoints already approved no longer count, the jump's own line says so after the jump is made; the preview does not. Continuing through the remaining stage gates preserves existing Unit approvals.

**Forward jump** (target is ahead of current position):
1. Resolves target: `--stage` accepts a slug (`code-generation`) or display number (`3.5`). `--phase` accepts a name (`construction`) or number (`3`), resolves to the first in-scope stage of that phase.
2. Checks for an existing state file. With none there is no workflow to jump in: the engine runs the requested stage directly (a plain `run-stage`, no intent is created), and a stage the scope skips runs with one line saying so.
3. Checks the target against the plan. A stage the plan skips is put back on the plan first (`recompose --add <slug> --reason 'jump to <slug>'`, then `aidlc-jump.ts execute`), so the jump does what was asked; `recompose` still refuses a flip the plan cannot take and names what to do instead. A skipped stage behind or at the current stage is refused with the isolated-run alternative (`--stage <slug> --single`), because going back would run every stage after it again.
4. Marks intermediate in-scope stages as `[S]` (skipped via jump). Already-completed `[x]` stages are left unchanged. Under solo unit-major Construction, while Current Stage is a per-unit stage, an explicit jump still goes through. A target that is the step the walk is already on (a Unit's work, summary, or pause) is routed like a plain `next`, so nothing is skipped (a parked workflow is first unparked, as with `--resume`). If the person names that Unit and asks for a change (`--change`), and the step is waiting on its summary confirmation or the walk would otherwise hand back only the review or completion step for work written in this attempt (or would after resuming a paused Unit), the engine reopens the step for that Unit with `--via change`, whether live or paused. The change does not wait for a review request or verdict. Paused there before its files are all written, the person's change picks it up (`aidlc-state.ts unit resume`) and is made on the step, as on the live step. Asked for by name with no change, the step carries on there. A target that is a per-unit stage the Unit in flight already finished is reopened, with every later per-unit stage, for that Unit only: the directive names `aidlc-jump.ts reopen --target <stage> --stages <stage,...> --units <unit>`, which writes the same Unit-scoped `GATE_REJECTED` a Unit checkpoint's Request Changes writes, so only that Unit redoes those stages (its Code Generation Plan Approval included) and every other Unit keeps its finished, approved work. Unit lifecycle receipts are floored per Unit under solo unit-major Construction, with checkpoints on or off, so the row reaches that Unit only. `next --stage <stage> --every-unit` reopens it for every Unit that reached it, including the Unit on that step, and `--unit <name>` for that Unit; a Unit that has not reached the stage gets a one-line answer and nothing runs, and either flag without `--stage`, or `--unit` without a name, is a plain error. The same holds when the stage gates have moved Current Stage on to a later per-unit stage, where the jump resolves backward, and, for a named Unit (`--unit`), once Current Stage has moved past the per-unit stages to a later Construction stage such as Build and Test: there the reopen also moves Current Stage back to the target, resetting the target and the stages after it as a backward jump does but with no `STAGE_JUMPED`, so only that Unit redoes them and Build and Test runs again after it. From there a jump back with no Unit named, or `--every-unit`, is the ordinary backward jump, whose `STAGE_JUMPED` starts a new attempt from the target on: every Unit redoes the target and the stages after it and keeps the ones before it. In solo work, while a Unit is still on its way through the per-unit stages, `aidlc-jump.ts execute --direction backward` or `--direction redo` to a per-unit stage with no Unit named is refused when another Unit has finished work from that stage on (`soloJumpBackRefusal`, #4069): nothing is written, and the refusal names `next --stage <stage>` (for the Unit in flight only, when it has finished that stage), `--unit <name>` and `--every-unit`, and asks the person which they mean when they did not say. A Request Changes report on such a stage (`report --result rejected`, for the Unit named, or with none named for the Unit the walk is on) reopens it the same way for that Unit only, with `--via change`, instead of rejecting the stage for every Unit; on the step that Unit is working on now, it makes the change in that work (`soloUnitStepChange`). At the one late question (unit-major with Unit checkpoints off), a change the person asks for one listed stage adds `--change`: the reopen carries `--via change`, its rows keep the person's words as the change, `next` routes the reopened Units' steps before the open gate, and the agent makes the change from their words with no keep, change or redo question; then the same one question comes back. A Unit with an open step that is not reopened is paused first (`aidlc-state.ts unit pause --set-aside-for <reopened unit>`; for a step already paused the verb keeps its own reason and next action, so recorded words are never printed into the command), and a parked workflow is unparked first. The line says so: "Paused unit beta at Code Generation and reopened NFR Design for unit alpha. You can pick beta up again any time." The walk does not stop at a set-aside pause while the Unit it was set aside for has work; it then asks to pick the set-aside Unit up again, and `next --stage <its step> --unit <it>` picks it up earlier (pausing the Unit in flight the same way, then `unit resume`). A Unit in progress goes first in the walk. A `--unit` jump the walk cannot honor (stage-major Construction, a stage that is not per-unit, or, with checkpoints off, a stage already approved for every Unit) changes nothing: the print directive gives the agent one line for the person ("... Nothing changed. Do you want me to reopen it for every unit?") and, for the agent only, `next --stage <stage> --every-unit` to run if the person says yes. There `--every-unit` means exactly the ordinary jump, so it runs it and the agent says in one line what it reopened. The state-transition guard treats `jump reopen` as a lifecycle mutation, so a delegated subagent cannot run it. A later per-unit stage moves only the Unit in flight on, the first Unit before any Unit has finished work included: the directive names `aidlc-jump.ts execute --target <stage> --direction forward --units <unit> --stages <stage,...>`, which skips each named step for that Unit with the state tool's own one-Unit skip (`aidlc-state.ts skip <stage> --unit <unit>`, a `UNIT_SKIPPED` receipt) and reports exactly those steps as `stages_skipped`. It writes no `STAGE_JUMPED`, marks no checkbox another Unit still owes, and leaves Current Stage alone, so every other Unit keeps its finished, approved work. The steps are the ones the walk would stop that Unit at before the target. A parked workflow is unparked first, and the line names `/aidlc --stage <earliest skipped step> --unit <unit>` as the way back; a step skipped in the current attempt counts as reached, so that reopen works once the walk has moved past the Unit. That move tells the agent to say in one line what it skipped and that `/aidlc --stage <earliest skipped step> --unit <unit>` reopens it. A team's main checkout that works every Unit itself (no team holds a claim on a Unit) takes a forward jump the same way, with a Unit's open approval counting as the step its walk is on; a jump asked for every Unit (`--every-unit`) stays stage-wide there. Any other forward target is jumped as usual (by `next` itself wherever it makes a plain jump), and the jump's own line names, per Unit, the steps it skips that the Unit has not finished (their files stay) and the steps the Unit finished from the target on that start over and need their approvals again, with the earliest skipped step as the way back (`forwardJumpUnitSteps`, read before the jump writes the state; `forwardJumpNotice` says it). With nothing to say for any Unit (every Unit finished, at the one late question), it names the stages whose approval it skips, as any forward jump does. On a team's main (`Unit Ownership: team`), a target past the per-unit stages while one of them is still open leaves them as they are, whether or not someone has taken a Unit yet, as a jump back before them does: the board gives way to the walk on the checkout that made the plan while the walk has a step left (a teammate's clone keeps the board, a merge the lead turned down waits on its team, and once the last stage is approved the board is back until every Unit lands; a main nobody has taken from and that never shared the plan has no board and ends with its finished line), each Unit still comes up for review and lands into them as it finishes, and the jump's line adds which Units are still open and whose (`unitsStillOpenLine`, with the teams' claim refs fetched first), with no way back named. The land that records the last Unit, or the walk that finishes it there, marks them done (`refresh-unit-progress`). There, once someone has taken a Unit, a redo of a per-unit stage for every Unit (the stage named with no Unit, `--every-unit`, the re-entry Redo or jump, or a move back to it) on a checkout with no claim reopens it only for the Units that checkout builds (a move ahead within the per-unit stages for every Unit moves them on, as the move with no Unit named does) (`teamRedoNarrowed`, `jump reopen --units ... --via redo`, no `STAGE_JUMPED`) and says in one line which Units it left and why; with none, nothing changes and the line says so, and the offer to reopen it for every unit is not made. A target the plan or an earlier release's jump skipped is outside the per-unit stages and goes as before. Like every jump's line, it is kept for the next step the agent speaks from, and carried in the jump's output only when no chat can hold it.
5. Warns about missing upstream artifacts. It does not ask for confirmation: the person asked for the jump.
6. Creates stage-level tasks and begins execution from the target stage.

**Backward jump** (target is behind current position):
1. Same resolution and validation as forward jump.
2. Resets all downstream stages (after the target) to `[ ]` (not started). Artifacts on disk are preserved, not deleted.
3. When the target stage and subsequent stages re-execute, they detect existing artifacts and offer: Keep / Modify / Redo from scratch, unless the person already said which they want (for example, they asked to redo it).
4. Creates stage-level tasks and begins execution from the target stage.

In a checkout that holds a team Unit's claim, `next --stage <stage> --unit <unit> --change` reopens the Unit's current step and its later per-Unit steps for that Unit alone if only review or completion is owed, whether the Unit is live or paused. If the Unit is paused with work still to do, the engine prints `aidlc-state.ts unit resume`, and the conductor makes the change on the resumed step without recording a rejection. Naming the paused step without `--change` follows ordinary routing. Parking the checkout is separate: a change to the current step does not unpark it.

Composable with `--scope` (to set/override scope), `--depth` (to override depth level), and `--test-strategy` (to override test volume).

### `/aidlc --scope <scope>` -- Set/Override Scope

Sets the workflow scope. When used alone (`/aidlc --scope bugfix`), behaves like `/aidlc bugfix`. When combined with `--stage` or `--phase`, provides the scope for jump operations. Can be combined with `--depth` and `--test-strategy` to override defaults.

### `/aidlc --depth <level>` -- Override Depth

Overrides the depth level (minimal, standard, comprehensive). When used alone, updates the active workflow's depth. When combined with `--scope`, overrides the new scope's default. Logs a `DEPTH_CHANGED` audit event for standalone changes.

### `/aidlc --test-strategy <level>` -- Override Test Strategy

Overrides the test volume strategy (minimal, standard, comprehensive) independently of depth. Defaults to the current depth when not specified. Allows combinations like `--depth standard --test-strategy minimal` for full artifacts with minimal testing. Logs a `TEST_STRATEGY_CHANGED` audit event for standalone changes.

### `/aidlc --project-type <type>` -- New Project or Existing Code

The person's word on whether the work is a new project (`greenfield`) or existing code (`brownfield`), which wins over the workspace scan. With no workflow, `next` threads it onto the creation command and the scope-confirm and compose answers, the composer dispatch tells the composer to score the plan with it in place of the scan's type, and the ceremony preview counts Reverse Engineering accordingly. With a workflow running, and before any other branch reads the request (a jump, a single run, compose, a setting), `next` emits a `print` naming `workspace reclassify --project-type <type>` (rescan, `Project Type Source: you`, repos found since creation, Reverse Engineering back on or off the plan, `WORKSPACE_RECLASSIFIED`) bound to the selected work's `--intent` and `--space`, with `--message <id>` for the agent to fill with the id of the person's message that said the type (the print names the ids and times of the messages it can name), so the change records that message as `Message Id` and its words as `Person Reply`. The reclassify reply is a typed directive; the person's lines are kept for the chat and said with the next step the agent speaks from (see [Lines carried to the next spoken step](#lines-carried-to-the-next-spoken-step)). Said on its own, it always rescans and replies with a `done` that continues, so a bare `next` follows; typed with more, the print adds `--then-rerun`, the reply is a `print` naming the same `next` command, and that command runs again and, once the state holds that type as the person's, the rest of the request routes as usual, so nothing typed with it is dropped. On the happy path, `next` then makes the redo itself (`aidlc-jump execute --target reverse-engineering --direction redo`, at Code Generation too) when Reverse Engineering is on the plan, not started, behind the cursor, and no Construction stage has started, and the same `next` returns Reverse Engineering's step; the redo leaves finished stages alone and the walk returns to the stage the person was on. The jump says so in one line ("Once you approve the code's documentation, we're back at ..."), carried in that step's `change_notices` rather than kept for the chat (on Kiro CLI's prompt-hook dispatch it is kept for the chat), so a step the agent leaves for a skip typed with the yes takes the line along; the reclassify reply leaves it out, because the route is decided only when the jump runs. A Stop-hook or route-check probe, and a `next` that already made a jump, name the redo in a run-then-continue `print` instead. When the scan set the work up as greenfield and the folder now scans brownfield before Construction, `next` returns a `project-type` ask (outside an open gate) whose two commands, bound to the work asked about, both record the type as the person's.

### Intent creation -- the Initialization phase

There is no separate scaffold command (the earlier `init` flag was retired; the workspace shell ships pre-built in the installed or versioned `runtime/<harness>/` projection). The three Initialization stages (workspace-scaffold, workspace-detection, state-init) run deterministically inside `aidlc-utility intent-create`, named by the engine when work starts (a description of the work and the plan the person picks, or a named scope with a description; a bare `/aidlc` creates nothing), or explicitly via the `/aidlc-init` packaging. Creation mints the intent's record dir at `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/` with state initialised, scope routing applied, and the workflow positioned at the first post-Initialization stage:

1. Creates the record dir tree (idempotent -- skips existing directories/files): the `audit/` shard dir, one empty artifact directory per phase the scope runs (a phase with no EXECUTE stage under the active scope gets none, matching the `PHASE_SKIPPED` events in step 4), and the verification directory. Per-stage directories are not pre-created at creation: `next` makes a stage's directory when it hands out the step that writes there (the stage's own folder and each folder of the files the step names, a Unit's `construction/<unit>/<stage>/`, Code Generation's plan folder for each Unit of a batch and Reverse Engineering's `.aidlc-engine/codekb-stage-<repo>/` staging folder among them), because the Copilot CLI's file tool makes no folders and, while a code plan waits, the plan-approval guard refuses a shell command it cannot read as a record write.
2. Creates the empty space-level `aidlc/spaces/<space>/knowledge/` directory (a sibling of the space's `intents/`) and the space's empty `codekb/` parent. It is free-form with no fixed file set - creation seeds no per-agent subdirectories and no READMEs; the team adds files itself.
3. Scans the workspace and writes the intent's `aidlc-state.md` with the actual phase (e.g., `IDEATION` for `--scope feature`), the resolved scope, and the stage plan derived from the compiled scope grid (`scope-grid.json`, the transpose of each stage's `scopes:` frontmatter). The exact initial description is persisted as one JSON string in committed `project-description.json`; the state names that source and keeps a safe single-line `Project` preview.
4. Emits the full event sequence: `WORKFLOW_STARTED`, `WORKSPACE_SCAFFOLDED`, `WORKSPACE_SCANNED`, `WORKSPACE_INITIALISED`, `PHASE_STARTED` for the first executing phase, `STAGE_STARTED` + `STAGE_COMPLETED` for each Initialization stage, plus `PHASE_SKIPPED` events for any phases the scope skips.
5. Auto-creates only on a workspace with no unfinished intents (archived and finished intents do not count); with unfinished intents present and no active cursor, the engine prompts the user to pick one of them, each named with where it stands (`at <stage>`, or `in Construction` for work going Unit by Unit), rather than creating a duplicate; a bare `next` asks the same instead of answering that no workflow exists, and so does `next --resume` when more than one piece is open; with exactly one, which can be selected here, a bare `next --resume` picks it up and says so in one line ("Picked up `<work>`, the only open work; it is at <stage>. You can start something new any time."). Finished intents are not listed or counted in that prompt; `/aidlc intent list` still shows them. A lone record found only because it is the only one (a fresh clone of a teammate's work) counts as not selected, so a bare `/aidlc` there also asks; a resumed session that carries its own UUID stamp is the exception, and continues that intent. There is no workflow re-birth flag; this is unrelated to project-level `aidlc config`.
6. When creation was reached via the auto-creation print, the conductor re-runs `next` and continues into the first post-Initialization stage; the explicit `/aidlc-init --scope <name> <description>` packaging stops after Initialization so the user invokes `/aidlc` again to begin interactively. `/aidlc-init --scope <name>` with no description creates nothing itself: it runs `next --new-intent --scope <name>`, which takes the step a scope named alone takes (it asks what the work is for); the answer starts the work, beside any work in progress. `/aidlc-init` with a description and no `--scope` creates nothing itself: it passes the description to `next --new-intent`, which, with no `--scope`, returns the same scope-confirm or compose offer as `/aidlc "<description>"` on a fresh workspace (and leaves any work in progress alone), carrying `--depth`, `--test-strategy`, and `--project-type` on the answer commands; once the user chooses, the flow continues as `/aidlc` does.

### Resume (State File Exists)

When the active intent's `aidlc-state.md` exists and a new harness session re-enters with bare `/aidlc`, the session-start context tells the conductor to carry on with the work, the same as `/aidlc --resume`: the first call is `next --resume`, with no resume menu. After the first line that says where the work picks up, the conductor says the recovery protocol's one SAY line, that the person can ask to redo, jump to a stage, or start fresh. When they do, the conductor reads which one they mean and reports it with `report --result resumed --choice <redo|jump|fresh>` (plus `--target <stage slug>` for a named stage); none of the person's words travel in that command, and the engine keeps the per-choice routing deterministic.

1. The session-start hook reads the state file and injects the persisted scope, phase, stage, status, agent, and next action.
2. On bare `/aidlc` re-entry, the conductor calls `next --resume` and continues.
3. When the person asks to redo, jump, or start fresh, the conductor reads which one they mean and reports it as a typed choice (`report --result resumed --choice ...`); the engine routes that choice, never the person's words, and returns the exact follow-up move.

Under solo unit-major Construction, Current Stage stays on the first per-unit stage while each Unit works through the later ones. The session-start context therefore names the active Unit's own stage (`Active Unit: <unit> on <stage>` and `Current Step: <stage> for unit <unit>`). `/aidlc --status` names it the same way, from the step the engine last handed out when the Unit's fields are gone (between its steps, at its checkpoint), and, from the walk itself (`unitWalkStanding`), its Construction line counts Units and says where each one stands while one is open ("Unit 2 of 6: u1 done, u2 at Functional Design, u3, u4, u5 and u6 not started"), and Next Stage names what comes next for the Unit in progress ("NFR Requirements for u2", "the Unit checkpoint for u2"), in place of the Next Stage field, which stays on the stage after the block's first; a setting typed while a Unit is open ends with where the work picks up, from the walk's own step ("The work picks up at Code Generation for u2-note-tags.", or "at the Unit checkpoint for u2-note-tags." while the Unit waits there). Once any Unit has finished work, Redo names no jump, because a redo jump would throw away every Unit's finished work. It names `aidlc-jump.ts reopen --via redo` for that Unit's step instead, with no question, so only that Unit redoes it from a new attempt: the step the Unit is on or paused at (its build progress and Plan Approval do not carry over), the summary's step, or at a Unit checkpoint the last step the Unit did. The agent tells the person in one line what is redone; for Code Generation that is the plan too, which comes back to them for approval unless plan approval is off. A step the Unit has not started yet has nothing to reset, so Redo there tells the conductor to re-run `next` and do it. The reopen records Redo as the answer to that step's artifact re-use question, so the step's directive carries `artifact_reuse` and the conductor redoes it without asking Keep, Modify or Redo again. The other Units keep their finished work, reviews, Plan Approvals and checkpoint approvals.

Explicit `/aidlc --resume` takes the same route: the dispatcher calls `next --resume`, which falls through to the same continuation route as bare `next`. A parked workflow still emits the unpark instruction first; with no selected state, a bare `--resume` picks up the one unfinished piece in the space (one line names it and where it stands), more than one is put to the person to pick, and only an empty space errors; and `/aidlc --resume --stage <slug>` takes the explicit jump route. Words beside `--resume` (the person's `/aidlc --resume redo the scan`, or words the agent puts after it) are read as `next` reads the line without it (`resumeWithWords`): the readings of words over work above, a workspace command such as `space default`, the pick where none is selected; settings and stage changes typed with them are taken as they are without it, so the refusals of `--review`, a ceremony or `--skip`/`--add` beside a resume mode do not apply. Over parked work the resume still unparks first, and the unpark instruction's re-run carries what was typed: the settings, the stage changes and the words, in a request file of their own in `aidlc/.aidlc-engine/request-text/` (one per chat), so a line break or a character cmd.exe reads comes through as typed. A jump or a single run with words keeps its own route.

### When the hooks have never run

`next` checks one thing before it does any work, right after it resolves the conversation's workflow: on a harness whose `harness.json` declares `hookActivation.agentStep`, a conversation that has joined a workflow with a stage or gate event but no hook heartbeat in that record (`hookLiveness(...).neverFired`, read for the engine's own selection) gets one `print` directive and nothing else, at the first `next` that reads it. The turn that created a record beat before the record existed: the host's hooks wrote that heartbeat to a space's pre-workflow folder (the space it left, when `space-create` and `space switch` ran in the same command), or to the record the chat was on, and `intent-create` and `next` run as one shell command leave none in the new record (#2263). So `hookLiveness` counts, for a record with no heartbeat of its own, the newest such beat in any space from `HOOK_HEARTBEAT_STALE_SLACK_MS` (five minutes) before the record's first event up to that event, and only while both the record's newest stage or gate event and the clock are within the same slack of it, the rule `stale` uses (a record parked at a gate writes no stage event); past that, the record's own hooks should have beaten. `hookHealthNotice`'s advisory `notRunInWorkflow` line and `doctor`'s diagnostic read the same liveness. The stop's message tells the agent not to run AI-DLC's hook scripts itself, not to offer to switch a check off, not to look for another cause, and, while it fixes this, not to take on other doctor problems or change anything outside the project's folder; then it gives the harness's own step: what the agent does itself (for example set `chat.useHooks` in `.vscode/settings.json` on Copilot, or `disableAllHooks` in `.claude/settings.local.json` on Claude Code) and the exact line it then shows the person (where the harness declares `hookActivation.registration` and that file is missing, not valid JSON or registers none of AI-DLC's hooks, `.claude/settings.json` on Claude Code, the step is instead the one line naming its repair: doctor's `config` command for a missing file or one without AI-DLC's hooks, the file itself for one that is not valid JSON, and doctor's hooks rows give the same line; where the harness declares `hookActivation.startedInsideProject` and the host's own record of the chat says it was started in a folder inside the project rather than the project folder itself, Claude Code's `sessions/<pid>.json` in its config folder or the first line of a Codex thread's rollout, read only and for that one field, the step is instead that one line, naming the project folder to start the tool in, and doctor gives the same line). There is no stop for an unattended run (`AIDLC_UNATTENDED=1`), when the human-presence check is off (the environment variable or the recorded switch; Copilot's `notRunInWorkflow` notice still appears), for a conversation that has not joined, in a delegated worktree, or when a link on the way to the record's hooks-health directory keeps any heartbeat from being written. A `next` that does not move the workflow (`--status`, `--doctor`, `--help`, `--version`, configuration, the intent, space, plugin and knowledge commands, `park`, `team-board`, a claim or release) runs as asked. Where the step runs the engine again, it tells the agent to run the stopped command again exactly as it ran it, in fixed words (the command's own arguments never enter the message), so what that command carried goes on. A harness declares `agentStep` only when a hook on the agent's own shell command writes its heartbeat before the engine runs, even with its own check switched off; Cursor does not. Before any workflow exists, a harness that also declares `notRunYet` (its hooks beat on every message of the person's, the first one included: the human-turn hook writes a heartbeat outside any record then) stops the first `next` the same way when there is no heartbeat at all, with no slack (there is no stage or gate event yet to measure one from), so the person sees their step before any work. Where that step can have the person start a new chat (opencode, Kiro CLI on either Kiro row and an ACP client, the Copilot CLI, Claude Code's restart line, and the start-folder line on Claude Code and Codex), that chat never saw the command, so the stop keeps it, inside a workflow or before one: a stopped `next` that carries more than a bare `next` or `--resume` is stored with its arguments as they reached the engine (a `--request-file` already read into them), its space, and the workflow it was stopped in (folder and uuid), as `aidlc/.aidlc-engine/sessions/restarts/<id>.json`, machine-local and gitignored, and the line the person is shown names it as `<entry> --request <id>` (only the id: the command's arguments never enter the line, and doctor's steps keep the bare entry). In the new chat, `next --request <id>`, alone, runs that command once as if the person had typed it there: the jump, words, scope or settings it carried go through the same routing they would have taken, when it carried words and the step it returns is a `print` in a chat other than the one that kept it, that print starts with the person's kept words, whole as long as the step can still be sent, and otherwise cut and marked so, with a line telling the agent that a step passing them on has it tell the person their request was too long to carry on whole (that chat never saw them), and the step's `narration` starts with "Carrying on with your earlier request." It runs only in the space it was stopped in and, when it was stopped in a workflow, in that work: with that work here but another or none selected, it returns a `print` that switches to it (and to its space) and names the same command again; with this chat not joined to it, an `error` naming the `<entry> intent switch <record>` line that joins it from this chat; with that space or work gone, an `error`, and nothing runs. When its routing ends in an `error`, the error shows the kept line (quoted, cut at 600 characters), so the person can ask for it again. Anything beside the id (the person's words, a flag, a request file, another id) runs nothing and returns a `print` that shows the kept request (quoted, whole when the step can carry it, otherwise cut at 600 characters and marked so) and has the agent read both, and drops that request's same-chat file: if the person's words beside the id change or cancel the kept request, the agent follows them and does not run the id; otherwise it runs the id alone first and, once its step is done, what was beside it as its own `next` (the person's words are in that chat, or in the request file named beside the id, which the agent passes on before it writes another request there; if that run stops again for a restart, the agent tells the person to send them again in the new chat); words after `--` are never read as an id. The engine and the Copilot adapter read that shape with the same function (`keptRestartLine`). Running it marks it taken (`<id>.taken`, created once) before its routing starts, and the mark stays whatever its step says, so the same line again, from this chat or another, returns a `print` saying it was already used once (and, if it was refused then, to ask for it again) and naming a bare `next` (with more beside it, a `print` saying nothing ran and to run that more without the id); a mark that cannot be written lets it run and says so in one line (kept for the step the agent speaks from, or in this step's `change_notices` when no chat is known). Inside a selected workflow a bare `next` or `--resume` never runs a kept command. A kept command stopped again keeps its id, and the same command stopped again in the same chat keeps the id it has while that id has not run. Before any workflow, a request (its words, or a scope, with only creation settings) is also written to `aidlc/.aidlc-engine/sessions/kept-request.json`, naming the same id, for a step that carries on in the same chat: the first bare `next` with no workflow selected routes it once and drops the file, unless that id already ran (and running the id first drops the file); a request the person types instead drops the file, and an id line already shown still runs its own request. The file is read only as a regular file no larger than a request of the full request size (`REQUEST_MAX_BYTES`, 128 KiB) can take as JSON with the record's own fields (`KEPT_REQUEST_MAX_BYTES`: six times that size plus 4 KiB), with no link on the way from the project folder, for a day, for the same space, and only when it still parses as a request. Kept commands and their marks follow `question-retention-days`.


### When the work was set up with a newer AI-DLC

A record whose `State Version` is newer than the one this build reads (`classifyStateVersion`'s `future` verdict; AI-DLC 2.12 writes 9 on team work, and on work whose approved Unit plan carries a `repos:` line) is never advanced, claimed or released here: the step that would have refused it is `newerWorkOffer` (aidlc-orchestrate), at `next`'s version check, before its claim and release branch, and at `report`'s. `STATE_VERSION_RELEASES` (aidlc-state-upgrade) names the first release that writes each newer version, said "AI-DLC 2.12 or newer"; a version it does not name is "a newer AI-DLC". On a native install that updates itself, the step is one `ask` (`ask_type: ai-dlc-update`, response route `command`, no question id and no question record): "This plan was set up with AI-DLC 2.12 or newer, and this computer has 2.11.5. Want me to update AI-DLC now and carry on?" (for a request that starts new work, its first words name "The work selected here"). Its two choices answer with `next --update-ai-dlc <now|later> --request <id>`, where the id names the `next` as the person typed it (a `report` keeps a bare `next`), kept as the hooks-off stop keeps one (`aidlc/.aidlc-engine/sessions/restarts/<id>.json`, below); the question adds no row to the record. `now` returns a `print` naming the person's own update, the project's refresh and the carry-on, in that order: `aidlc update`, `aidlc config --harness <name> --yes`, then `next --update-ai-dlc done --request <id>`, so each command runs in the agent's shell under the host's own permission prompt (Codex's shipped rules leave `aidlc update` to its ask). `later` is a turn-ending `print` with one line. `done` runs the kept request as `--request <id>` alone does; on a build that still cannot read the record it is a turn-ending `print` saying AI-DLC is still that version on this computer, and the question is not asked again in that turn. A copied project, a pinned one (`.aidlc-version`), an install a package manager owns (Homebrew, Nix) and an unattended run (`AIDLC_UNATTENDED=1`) are asked nothing: a turn-ending `print` gives the person `newerStateStep`'s one line with that install's own step (the copy's setup command run from the newer release's copy runtime, the pin, or the manager's upgrade), the line doctor's `state version compatible` row and `unit claim`/`unit release` give too. A request the flag cannot carry (`--update-ai-dlc` with another value, or beside anything but `--request <id>`) is an `error` and runs nothing.

The same step answers `next` at one more place: a flag it does not take, with no words of the person's beside it (`intent` unset), in a project whose AI-DLC files a newer release set up (`newerSetUpOf` in aidlc-state-upgrade, for the harness this runs in; a copied or pinned project never matches), which is how a newer release's skill meets this build. Its lines then name the project and that release (`This project was set up with a newer AI-DLC, <its release>, and this computer has <yours>. Want me to update AI-DLC now and carry on?`), `now` reads the same predicate when no newer record is here, and no other step looks; anywhere else the flag gets its usual print.

---

## Session Management

### Session Resume Flow

Bare session re-entry on an active intent and explicit resume take the same route: the first call is `next --resume`, so a parked workflow is unparked and the work carries on, with no resume menu. The conductor says where the work picked up and that the person can ask to redo, jump to a stage, or start fresh instead, except when the step is an open question shown again, which is said on its own; such a request goes to `report --result resumed --choice <redo|jump|fresh>`, which returns the exact follow-up move. The first step at the stage the work was parked at carries what the person said when they stopped it (`parked_reply`, from the `WORKFLOW_PARKED` row's Person Reply), until a row of that stage says the agent acted there.

```mermaid
flowchart TD
    START(["/aidlc invoked"])
    MODE{"Invocation"}
    STATE_EXISTS{"Active intent\nexists?"}
    RESUME_STATE{"State exists?"}
    PARKED{"Workflow parked?"}
    UNPARK["Print unpark command"]
    CONTINUE["Normal next routing:\nload-steering / run-stage"]
    OTHER["Person asks to redo,\njump, or start fresh:\nreport --result resumed"]
    JUMP["Explicit stage jump"]
    NO_STATE["Error: no workflow state"]
    SCOPE_DETECT{"Known scope\nor freeform text?"}
    KNOWN_SCOPE["Use explicit scope"]
    FREEFORM["Agent proposes\nthe plan"]
    CONFIRM_SCOPE["Confirm scope\nwith user"]
    CREATE["Creation the intent:\nmint record dir,\nstate + audit, begin\nfirst stage"]

    START --> MODE
    MODE -->|"bare /aidlc"| STATE_EXISTS
    MODE -->|"/aidlc --resume"| RESUME_STATE
    MODE -->|"/aidlc --resume --stage"| JUMP

    STATE_EXISTS -->|"Yes: next --resume"| PARKED
    STATE_EXISTS -->|No| SCOPE_DETECT

    RESUME_STATE -->|No| NO_STATE
    RESUME_STATE -->|Yes| PARKED
    PARKED -->|Yes| UNPARK --> CONTINUE
    PARKED -->|No| CONTINUE
    CONTINUE -.->|"any time"| OTHER

    SCOPE_DETECT -->|"Known scope"| KNOWN_SCOPE --> CONFIRM_SCOPE
    SCOPE_DETECT -->|"Freeform text"| FREEFORM --> CONFIRM_SCOPE
    CONFIRM_SCOPE --> CREATE

    style START fill:#e1bee7,stroke:#7b1fa2,color:#000
    style OTHER fill:#bbdefb,stroke:#1565c0,color:#000
    style CONTINUE fill:#c8e6c9,stroke:#388e3c,color:#000
    style CREATE fill:#c8e6c9,stroke:#388e3c,color:#000
    style NO_STATE fill:#ffcdd2,stroke:#c62828,color:#000
```

### State File Schema

The state file at `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/aidlc-state.md` (the intent's record dir) is generated by the engine according to the contract at `.claude/knowledge/aidlc-shared/state-template.md`. Stage rows come from the compiled `tools/data/stage-graph.json` plus `scope-grid.json`, not from the template. It uses State Version 8 (team work that records where its home is, the `Home Location` field, uses 9, written with that field, so an older AI-DLC stops at it; this build reads both) and contains:

| Section | Contents |
|---------|----------|
| Project Information | Project description, type (greenfield/brownfield), scope, start date, lifecycle phase, active agent, worktree path, Bolt refs, practices affirmed timestamp |
| Scope Configuration | Stages to execute, stages to skip (with reasons), depth level, test strategy, `Guard Policy` with its source, `Guards Off` (fences lowered for this piece of work), `Guards On` (fences forced on above the policy word), and the five ceremony lines (Sensors, Learnings, Summary Confirmation, Plan Approval, Collaborators). The fence lines appear only when used and never include human presence, which has no per-work switch. |
| Workspace State | Project root, detected languages, frameworks, build system |
| Execution Plan Summary | Total stages, completed count, in-progress stage |
| Runtime State | Revision count, Construction checkpoints, iteration and execution selection, receipt-bound Construction Verification Command, plus optional Unit ownership and Unit gate rhythm |
| Phase Progress | Per-phase status |
| Stage Progress | Per-stage checkboxes generated from the compiled graph, organized by phase (see below) |
| Unit Progress | Present only for team-owned unit-major Construction; a derived DAG/artifact/receipt/gate projection rewritten on every `next` |
| Current Status | Lifecycle phase, current/next stage, status, last updated timestamp |
| Session Resume Point | Last completed stage, next action, pending artifacts |

**Stage Progress** uses six-state checkboxes:
- `[ ]` not started
- `[-]` in progress
- `[?]` awaiting your approval (gate open)
- `[R]` revising (you rejected the gate, stage is being revised)
- `[x]` completed (approved by user)
- `[S]` skipped (scope-excluded at init, cut via `skip`, or bypassed via `--stage`/`--phase` jump)

The Construction phase section follows the recorded iteration and checkpoint
policy (see [Construction Execution](#construction-execution) below). Each
per-Unit stage has a checkbox per Unit from `unit-of-work-dependency.md`;
`bolt-plan.md` is planning content, not the checkbox source. Under exact
`Unit Ownership: team`, the separate Unit Progress table carries one row per
Unit and one cell per applicable per-Unit Construction stage plus its Unit gate;
the Stage Progress rows remain one row per stage and become derived from those
columns. `Construction Autonomy Mode: [unset|autonomous|gated]` is recorded
under **Current Status** — written by a ladder answer or an explicit on-demand
grant or revocation, and honoured on session resume.

During active team fan-out, unscoped main emits a turn-terminal `notice` whose
message is the deterministic Team Construction board: Unit Progress, locally
observed claim movement, merge readiness, claimable Units, and blockers. Stop
hooks probe the same branch without cache or state writes. `/aidlc --status`
invokes the same pure board query in snapshot mode.

### Redo, Jump, or Start Fresh on Re-entry

Session re-entry, bare or with `--resume`, carries on (option 1) with no menu. The person can ask for one of the others in their own words; the conductor reads which one they mean and reports it via `report --result resumed --choice <resume|redo|jump|fresh>`, and the engine returns a per-choice directive naming the exact move. `--choice`, `--target`, and `--every-unit` are refused on any other report (and a re-entry request refuses `--single` and `--skeleton-stance`), `--target` on any choice but redo and jump, and `--unit` and `--every-unit` on any choice but redo and jump. A `--stage` the conductor kept from its gate reports is not refused: a redo reads it as the stage named when it is the stage or Unit step the work is on; resume, fresh and a report with `--target` leave it out; anywhere else the report says to name the stage with `--target`, and nothing moves. A redo that names a stage redoes it when it is the current stage or the step the Unit is on, jumps back to it when it already ran (in a solo Unit-by-Unit walk with no Unit named, a per-unit step the Unit in flight already did is that jump back, which reopens the step for that Unit, the block's first stage included), and, for named Units or every Unit, reopens a per-unit step for them; a Unit the work does not have is put to the person as one plain question naming the work's Units, and nothing moves. A stage that has not run yet is refused in words for the person, what happened and what they can say instead; a stage that is not a per-unit step is judged by its own checkbox even when Units are named, so such a redo never becomes a jump ahead. Every move a re-entry request names (resume, redo, jump, or fresh) carries the person's stop: its print says to make the move and then run `park` in place of the `next` that would carry on, when the person also asked to stop there for now (`--park` says they did; without it the conductor reads their words for it). Without `--choice`, the report routes nothing and names the typed form. The four choices:

**1. Resume from last checkpoint** -- The default. Continues from the in-progress stage: `next --resume` reads `aidlc-state.md` to determine completed/in-progress/not-started stages.

**2. Redo current stage** -- With `--unit <unit>` or `--every-unit` for the Units the person named, the directive names `next --stage <the step the walk is on>` with that flag, which reopens that step for those Units. When `--unit` names the Unit the walk is on, at the step it is on, that is the Unit's own Redo described below (`aidlc-jump.ts reopen ... --via redo`): a `next` naming it would only route back to where it stopped. Otherwise the directive names `aidlc-jump.ts execute --target <current> --direction redo --scope <scope>`, which resets the current stage's checkbox; the next `next` re-runs it from scratch. Under solo unit-major Construction, and on a team's main checkout that builds its Units itself (no claim of its own), once any Unit has finished work, Redo applies to the Unit the walk is on instead and the other Units keep their finished work, whether or not the person named that Unit or its step: it names `aidlc-jump.ts reopen ... --via redo` for that Unit's step, whether the Unit is on it, paused at it, or at its summary or checkpoint stop (after `aidlc-state.ts unpark` in a parked workflow). On a step the Unit has not started it names only `aidlc-state.ts unpark` in a parked workflow (re-run `next` and do the step). See the unit-major paragraph under "Resume (State File Exists)" above.

**3. Jump to stage** -- With `--target <stage slug>` for the stage the person named, the directive names `next --stage <that slug>`, with `--unit <unit>` or `--every-unit` carried over when the person named a Unit or said every Unit (an unknown stage is refused with the stage list, and an initialization stage gets the refusal `next --stage` gives for it, from the same check; a stage the plan skips, at or before the current stage, gets the question `next --stage` asks about it (run it on its own, leaving the plan as it is), from the same check, while one ahead of it is put back on the plan by `next --stage`; a Unit the work does not have, named for one of its per-unit steps, is put to the person as one plain question naming the work's Units, from the check `next --stage --unit` refuses it with; `next --stage` resolves the direction and validates the target). For a per-unit step it also names the same `next --stage` with `--change` (with `--unit` for the Unit a checkout claimed, else the Unit the walk is on, when the person named none), which the conductor runs instead when the person asked for a change to that step's work: a reopen records it as their change (`Reopen: change`); a paused step with work left resumes without a rejection. Without a target, it tells the conductor to ask which stage, then report again with it.

**4. Start fresh** -- The directive tells the conductor to ask what the new work is if the person has not said, then run `next --new-intent` with their description as one single-quoted argument (the shell-safe form the engine's own commands use), which offers the scope for confirmation as a new description does; the existing workflow stays in place alongside the new intent.

### Session Resume Context Loading

| Phase / Stage Type | Context Loaded |
|---|---|
| INITIALIZATION (0.1-0.3) | Guardrails only (workspace not yet detected) |
| IDEATION (1.1-1.7) | `<record>/ideation/` artifacts completed so far + guardrails |
| INCEPTION -- RE stages | `aidlc/spaces/<active-space>/codekb/<repo>/` + ideation artifacts |
| INCEPTION -- Requirements stages | Per-repo `codekb/` artifacts (if performed) + requirements artifacts |
| INCEPTION -- Design stages | Requirements + user stories + domain design artifacts |
| INCEPTION -- Delivery Planning | All inception artifacts |
| CONSTRUCTION -- Code Generation | Design artifacts for the current unit + story design + acceptance criteria + prior code |
| CONSTRUCTION -- Build/Test | Code generation outputs across all units (the stage-level ones for zero-Unit work) + test plans + build configuration |
| CONSTRUCTION -- CI/Infra | Infrastructure design + code generation outputs |
| OPERATION (4.1-4.7) | Construction outputs + operation artifacts; later stages (4.4+) also load deployment outputs from 4.1-4.3 |

---

## Scope-to-Stage Mapping

The scope determines which of the 34 stages execute and at what depth. Stages not in scope are skipped: no task is created for them and no approval gate is presented. All scopes begin with the Initialization phase (0.1-0.3).

### Complete Mapping

Authoritative data lives in the `.claude/scopes/aidlc-<name>.md` files plus each stage's `scopes:` frontmatter, compiled into `.claude/tools/data/scope-grid.json`. Run `aidlc engine gen scope-table` for the live compiled counts.

| Scope | Stages Included | EXECUTE / Total | Depth | Test Strategy |
|---|---|---|---|---|
| `enterprise` | All: 0.1-0.3, 1.1-1.7, 2.1-2.9, 3.1-3.8, 4.1-4.7 | 34 / 34 | Comprehensive | Comprehensive |
| `feature` | All: 0.1-0.3, 1.1-1.7, 2.1-2.9, 3.1-3.8, 4.1-4.7 | 34 / 34 | Standard | Standard |
| `mvp` | 0.1-0.3, 1.1, 1.3, 1.4, 1.6, 2.1 (if brownfield), 2.2, 2.3, 2.4, 2.5 (if UI), 2.6, 2.7, 2.8, 2.9, 3.1-3.5, 3.7, 3.8 | 23 / 34 | Standard | Standard |
| `poc` | 0.1-0.3, 1.1 (minimal), 2.1 (if brownfield), 2.3 (minimal), 3.5, 3.7 | 8 / 34 | Minimal | Minimal |
| `bugfix` | 0.1-0.3, 2.1 (if brownfield), 2.3 (minimal), 3.5, 3.7, 4.1, 4.3 | 9 / 34 | Minimal | Minimal |
| `refactor` | 0.1-0.3, 2.1 (if brownfield), 2.3 (minimal), 3.1 (refactoring plan), 3.5, 3.7, 4.1, 4.3 | 10 / 34 | Minimal | Minimal |
| `infra` | 0.1-0.3, 2.2, 2.3 (infra requirements), 3.2, 3.3, 3.4, 3.5 (IaC), 3.7, 3.8, 4.1, 4.2, 4.3, 4.4 | 15 / 34 | Standard | Standard |
| `security-patch` | 0.1-0.3, 2.1 (if brownfield), 2.3 (minimal), 3.2, 3.5, 3.7, 4.1, 4.3 | 10 / 34 | Minimal | Minimal |
| `classic` | 0.1-0.3, 2.1-2.9, 3.1-3.5, 3.7 (skips all Ideation, Code Review, CI Pipeline, and Operation) | 18 / 34 | Standard | Standard |
| `workshop` | 0.1-0.3, 2.1-2.9, 3.1-3.5, 3.7, 3.8, 4.1-4.7 (skips all ideation 1.1-1.7 and Code Review) | 26 / 34 | Standard | Minimal |
| `express` | 0.1-0.3, 2.1 (if brownfield), 2.3, 3.5, 3.7, 4.1, 4.3, 4.4 | 10 / 34 | Minimal | Minimal |

### Detailed Scope Breakdown

- **enterprise** -- All 34 stages with comprehensive depth. Every stage executes with full artifact detail, deep analysis, and all optional stages included. Suitable for regulated enterprise features requiring complete traceability.
- **feature** -- The full lifecycle: all 34 stages with standard depth. Same stage set as enterprise but with moderate artifact detail. Available explicitly through `--scope feature` and `/aidlc-feature`, or as the project default via `AWS_AIDLC_DEFAULT_SCOPE=feature`.
- **mvp** -- Skips part of Ideation (keeps Intent Capture, Feasibility, Scope Definition and Rough Mockups). Runs all of Inception and all of Construction but Code Review. No Operation.
- **poc** -- Minimal Ideation (only Intent Capture). Core Inception. Only Code Generation and Build and Test from Construction. No Operation.
- **bugfix** -- No Ideation. Reverse Engineering on existing code (to find the bug; a greenfield folder skips it) plus minimal Requirements Analysis. Code Generation, Build and Test, Deployment Pipeline, and Deployment Execution complete the fix path.
- **refactor** -- No Ideation. Same Inception start as bugfix. Adds Functional Design (as refactoring plan), then uses the same build, test, and deployment tail.
- **infra** -- No Ideation. Infra-focused Requirements Analysis. NFR stages + Infrastructure Design + Code Generation (writes the IaC under Plan Approval) + Build and Test + CI Pipeline from Construction. Deployment and Observability from Operation.
- **security-patch** -- No Ideation. Reverse Engineering on existing code to find vulnerability context plus minimal Requirements Analysis (the auditable statement of the vulnerability and its remediation criteria). NFR Requirements, Code Generation, Build and Test. Deployment Pipeline and Deployment Execution from Operation.
- **classic** -- The implicit default (when neither the user nor `AWS_AIDLC_DEFAULT_SCOPE` names a scope): v1-style ceremony through Inception and Construction: one human approval per Inception stage; in Construction, Unit by Unit, each Unit's Plan Approval and, under `gated` autonomy (**Review each checkpoint**), its Unit checkpoint, so the per-Unit design stages carry no gate of their own, while team-owned Units keep their per-stage or unit-end gates. Ideation is skipped and Operation remains a placeholder; stage-declared execution modes and support agents are unchanged. Only the three Initialization stages, Requirements Analysis, Units Generation, Delivery Planning, Code Generation, and Build and Test are ALWAYS; the remaining stages self-select. Standard depth and Standard test strategy preserve the production test floor. Walking-skeleton ceremony and summary confirmation are off. Sensors run and the learnings ritual runs. Reviews are advisory (one pass per stage, findings at the approval gate; with Guard Policy off or relaxed the agent first fixes its own slips the review found and has them checked once); reviews of Units a swarm builds keep the stage's own class. Per-intent `/aidlc --sensors on|off`, `--learnings on|off`, and `--summary-confirmation on|off` override the scope, while `AIDLC_DISABLE_SENSORS=1`, `AIDLC_DISABLE_LEARNINGS=1`, and `AIDLC_DISABLE_SUMMARY_CONFIRMATION=1` force their ceremony off. Approval gates, Plan Approval, human-turn authority, audit, and team write protection remain.
- **workshop** -- The compatible facilitated-session lifecycle: Inception, Construction, and Operation, with the established `workshop` / `lab` / `training` keywords, advisory stage reviews, and a Minimal test-strategy override.
- **express** -- The lightest requirements-to-deploy route: conditional Reverse Engineering, Requirements Analysis, one zero-Unit Code Generation iteration, Build and Test, and a conditional deploy/observability tail. It skips Units Generation, so Bolt, skeleton, ladder, per-Unit, and swarm paths are structurally unreachable. Code Generation artifact paths and validity receipts use the stage-level Construction directory. `review_cap: none` disables reviewers.

### Depth Levels

| Depth | Scopes | Characteristics |
|---|---|---|
| Minimal | poc, bugfix, refactor, security-patch, express | Minimal artifacts, brief analysis, optional stages skipped |
| Standard | feature, mvp, infra, classic, workshop | Full artifacts at moderate detail |
| Comprehensive | enterprise | Comprehensive artifacts with deep analysis, all stages execute |

---

## Stage Execution Engine

Every stage follows one of the four active execution patterns: inline, subagent, pipeline, or mob (30 / 2 / 1 / 1 in the shipped graph). The compiled stage graph (`tools/data/stage-graph.json`) carries each stage's mode; the engine reads it and delivers it on the `run-stage` directive as `directive.mode`. The Stage Graph table in `tables.md`, beside the orchestrator skill, is a human-readable mirror, not the dispatch source.

### Full Stage Lifecycle

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant SF as Stage File
    participant A as Agent (.md)
    participant K as Knowledge (6 steps)
    participant U as User
    participant S as aidlc-state.md
    participant AU as audit/ shard

    O->>A: 1. Apply load-steering parts, take on lead_persona, then read inline_context_paths
    Note over A: Rules and the lead's persona arrive as content - other personas and knowledge remain path-loaded

    O->>SF: 2. Read stage file
    Note over SF: directive.stage_file

    O->>K: 3. Read resolved inputs
    Note over K: directive.consumes

    O->>S: 4. Engine activates stage as [-]
    S->>AU: Emit STAGE_STARTED

    alt Inline Stage (30 of 34)
        O->>U: Execute stage work in conversation
        U-->>O: Answer questions, provide feedback
        O->>U: Present 5-part completion message
        O->>U: AskUserQuestion: Approval Gate
        U-->>O: Approve / Request Changes
    else Fully Dispatched Stage (3 of 34: subagent or pipeline)
        O->>O: Bundle context into Task prompt
        O->>O: Call Task tool (subagent_type set to the named agent)
        O-->>O: Receive structured summary
        O->>U: Present completion message from summary
        O->>U: AskUserQuestion: Approval Gate
        U-->>O: Approve / Request Changes
    else Mob Stage (1 of 34)
        O->>U: Execute lead draft inline
        O->>O: Dispatch blind support-agent contributions
        O->>U: Integrate as lead and present Approval Gate
        U-->>O: Approve / Request Changes
    end

    O->>S: 5. Report approved
    S->>AU: Atomically emit STAGE_COMPLETED
    O->>O: 6. Transition tasks, route to next stage
```

### Steering continuation recovery

Every stored `steering_payload` on a `load-steering` or `run-stage` marker has a
`steering_payload_receipt`, the payload's MAC under the local key. A
`continue` receipt that matches no current part falls back to current routing,
on Copilot as on every other harness. Stateful workflows route from their state
file regardless of the marker's route hint. Stateless runs replay the stored scope,
stage, and single-run flag only when the stored receipt verifies. Edited route
fields, or a legacy marker without that receipt, supply no trusted route: with
no state file, the engine returns an error directive saying the receipt matched
no current part and the stored route could not be verified. Issue a fresh
`next --scope <scope> --stage <stage>`, adding `--single` if it was a single run.
See [Rule delivery and the continuation cursor](06-hooks-and-tools.md#rule-delivery-and-the-continuation-cursor).

### Code Generation Unit record recovery

When a Unit's files are written and its remaining step is a review or completion
record, Code Generation keeps a `run-stage` directive naming that Unit and
carries the exact commands in `unit_record_step` (also its `gate_note`). The
conductor runs those commands and `next`, without rebuilding the stage body or
presenting the whole stage's gate. For a solo Unit after its first attempt, where
the build-start check applies, a review recorded before an ordered build has
started is no proof of that build: the build is handed out, not the completion.
Once it has started, something changed since that review, and the attempt's one
recovery review is still free, `next` prints the request for one review of the
work as it is now before it names the completion.
Normal directive publication refreshes stale state authority before the Plan
Approval hook sees the command. Normal plan
routing still applies: a changed or unapproved plan gets its repair or approval
step instead of a completion command. Unit artifacts, fresh review, and the
completion receipt keep their existing checks. Other stages retain their short
`print` recovery step; read-only routing probes publish nothing.

### Lines carried to the next spoken step

Some person-facing lines arrive on a step the agent passes through without
speaking: the `print` that creates the work ("Setting up the poc workflow for
this ... The folder has no code yet, so I'm starting this as a new project
..."), and the `workspace reclassify` reply. The agent runs those and goes on,
then speaks only at a later step, so a line left there was lost. A request
typed with its scope never passed an ask, so its creation line also says how a
pasted document was split (the `document_split` line); one typed straight to
compose hears it with the composer's start line, before the plan is offered.
The stages that read the document do not say it again. A plan composed
for the piece of work is named "the plan you approved" in the creation line and
"the approved plan" in the first stage's line, which a teammate picking the work
up also hears, never by the scope it was built on. The engine
keeps such lines for the chat (`aidlc/.aidlc-engine/sessions/<session>.person-lines`)
and puts them, in order and once, in the `change_notices` of the next
directive the agent speaks from (ahead of its own): an `ask`, `present-gate`,
`parked`, `error` or a final `done`, a print the agent stops after, a reading it
answers the person's words from (about finished work, or about the work while a
gate, a question or a stage waits), or any other directive that carries its own
`narration` or `change_notices`. Where the work picks up on `next --resume`
(`withPickUpLine`) and the framework phase rules put back in a space
(`withPhaseRulesAddedLine`) ride the same field of the step they come with.
`change_notices` is the one field for a line the person must hear, and its
`change_notices_note` the one order: once, as written, in the last message the
agent writes before the person replies (before the question, when the turn ends with one). That is the message
every host shows:
Copilot CLI headless writes one message in most turns and `claude -p` prints
only the last, so a line said as its step came was lost there. Kiro CLI's
hand-over of a step it ran itself gives its notices the same order. A line true
only before the work it describes keeps its own order in the step
(`plan_note` with plan approval off, `inputs_note`).
A rules part (`load-steering`) never takes them; its `run-stage` does. They
belong to the person's current turn: a newer prompt on the work, or fifteen
minutes with no prompt hook, drops them, so a line never surfaces later or in
another chat. The one ordinary line with no time limit is the offer to leave a
folder out that the plan-approval guard hook keeps as a build starts
(`personLineAged`): it is said with the next step the agent speaks from, however
long that build ran. A step that carried them marks them handed in the record, and they
ride no later step; when the agent leaves that step for a skip before the person
writes again (the stage is reported skipped, as when they said "skip it" with
their yes), they wait again for the next step the agent speaks from, so a project
type and its undo said with Reverse Engineering's step are said with the stage
after it instead. Reverse Engineering's own redo line ("Once you approve the code's
documentation, we're back at ...") and the line saying where the work picked up
("Picking up where we left off, at ...") are about the stage they skipped and do
not come back. The next stage or question step clears them. A line from a checkpoint the agent approves itself under Continue
automatically (a landing's files settled by hand, with the landing commit and
its `git show` and `git revert`; the batch approval's and Code Generation
gate's change lines; a stage finished over points its last review left open,
`keepLeftOpenLine` in `aidlc-review-brief.ts`, where one line stands for every such
stage the person has not heard of yet) is kept for the reply instead: it rides every step the
agent speaks from, and the question it logs before asking one in its own words
(`log decision`), so the step it stops on carries it however long the turn ran;
no time limit drops it, and it goes once the person writes after a step carried
it (the prompt hook), except when they answered a question box the agent showed
without logging it: no step stood just before that box, so the line rides on to
the reply that ends the turn. The line that says how many of the person's
messages a step left out (`fitKeptReplies`) is kept the same way, once in a chat
for one set of messages. In Codex's terminal the shell hook shows it under the
call that fetched the step; a step carries it everywhere else on Codex, and where
the hook did not show it.
The line on points a review left open is kept once more when the person picks the work up in a new chat
(`keepLeftOpenLineAtPickUp`): a chat whose first `SESSION_STARTED`,
`SESSION_RESUMED` or `HUMAN_TURN` row comes after the stage's own row in the
audit. Its record then marks the line as heard (`said`), and `chatsThatHeard`
reads that mark in every chat's record on this computer, so no later chat says it
again, unless the line still waits there and was never shown. A run with
`AIDLC_UNATTENDED=1` leaves it for the person's chat. There, and in status, a
stage whose documents no longer match the fingerprint its last finished review
recorded (`sumMovedSince`) is said as changed since, up to three documents by
name where their writes are on record; the line of the chat that finished the
stage never says it. The step that brings a Unit's own approval question does not
carry this line: `bolt checkpoint` hands on what that question does not name
itself. On Claude Code's interactive CLI, where the agent
often ends its turn in a question box with no message before it, every line kept
for the reply (the landing's, a plan closed, the rest) rides no step and no `log decision`,
and goes when a hook shows it: the shell hook under the call that ends the turn in
a question (that `log decision`, but for the plan approval batch, the step of a
question of the engine's own, or a Construction checkpoint's `bolt checkpoint --action ask`, whose own line on open points goes in its box when it fits), else the gate's box under its question, or the Stop
hook when the turn ends. The agent gets it with the person's next message, which may answer it
([`record-human-turn.ts`](06-hooks-and-tools.md)). Once that call has handed it to the shell hook it waits as
an ordinary marked line does: fifteen minutes, and with the next step the agent
speaks from if that hook did not show it. In a run where the person approves each checkpoint those
lines stay on their own step. When a file a landing settled by hand landed as
the Unit's version alone over a change the person made on main there, the
landing's line says that change is gone, naming only those files, with the
landing commit's `git show` and `git revert`, in either run, and the line that
said their change was kept names only the files that were.
On Claude Code's interactive CLI an ordinary kept line its writer marks `tool`
(the move forward's line, or the line that a build's look at a team's repository
did not answer) is shown by the shell hook after the command that wrote it, and
that command's step leaves it out ([Engine error relay](06-hooks-and-tools.md#engine-error-relay)), so the agent
gets it with the person's next message too;
an engine that does not know the mark hands it out as an ordinary line.
A line a tool gives inside a stage (`document-input`'s
`selection_note` and `onboard_note`) is said by the stage as soon as it gets
it, on a **SAY:** line in the stage file, next to the untrusted-path notice. Without a chat to keep them for, a line
stays on its own step.
A line that would push a step over its size limit waits for the next one.
The step's own `narration` stays its own line, said as it comes (on a
`run-stage`, in the same message as the stage's context reads).
When the reclassify reply names a finished stage that ran before the code was
there, the chat counts that stage's out-of-date warning as heard on that work
(in the same file), and the `stage_validity` advisory with that warning is
left off its later steps.

One such line comes from the creation itself. While a chat's plan question for
new work is open, the Plan-Approval guard keeps each file the agent writes there
with what it held just before
([Plan-Approval Guard Hook](06-hooks-and-tools.md#plan-approval-guard-hook)).
When the person's pick creates the work, `intent create` names the kept files
that still differ, once, with the way back worked out against git at that
moment: "Before this work started, src/app.js was changed;
`git checkout HEAD -- src/app.js` puts it back as last committed." A file that held
the person's uncommitted edits, or one outside git, is said to be beyond
undoing; a new file is to be deleted. The person's own edits, a teammate's pull and generated files
reach no hook and are never named. The work keeps what those files held before
(`.aidlc-engine/before-pick.json`), so a file the person puts back reads as
nobody's change when Code Generation accounts for its Units.

Another comes from an approval. While the work is still before Code Generation
at a stage that writes only AI-DLC's own records, the guard keeps the agent's
writes with the work (`.aidlc-engine/during-work.json`), except while the
person's own park stands (`Parked By: person`): nothing is kept then. `approve`
names the kept files that still differ, once, with the same way back: "During
Requirements Analysis, src/app.js was changed; `git checkout HEAD -- src/app.js`
puts it back as last committed." Their earlier content joins
`before-pick.json`. Writes once Code Generation is the step are its own
accounting's, and are never named this way.

### Inline Execution

Inline stages run directly in the orchestrator conversation. The user can interact with the stage in real time. Thirty of 34 stages are inline; the other four are dispatched (practices-discovery and code-generation subagents, reverse-engineering pipeline, user-stories mob).

The 6-step process:

1. **Load the stage steering.** Follow the ordered `load-steering` sequence until `run-stage`; it delivers every substantive active-space rule as content. The step carries the lead's persona as content (`lead_persona`); take it on, then read every `inline_context_paths` entry (on their first start, Deployment Pipeline, Deployment Execution and Observability Setup check whether they have anything to deploy or observe before the shipped methodology at the end of the list: the step's `context_note` says so). Support personas and knowledge remain path-loaded (a lead persona too large to ride beside its step is listed first instead); missing, unreadable, or invalid UTF-8 optional files are omitted from the roster and reported through specific or aggregated `context_warnings`.
2. **Read the stage file.** The conductor reads the exact `directive.stage_file`.
3. **Read resolved inputs.** The conductor reads the existing artifacts in `directive.consumes`, applying the stage's documented fallback for expected absent inputs.
4. **Load conditional protocol modules.** Read every file named by
   `directive.protocol_modules`, skipping a module already loaded earlier in the
   session. The field selects reviewer, ensemble, Construction, and swarm
   contracts; the SKILL's prose triggers are the compatibility fallback.
5. **Execute steps directly in conversation.** The orchestrator performs the stage work inline: asking questions, analyzing answers, producing artifacts, and interacting with the user.
6. **Follow stage-protocol.md for approval gates.** Every inline stage (except the 3 Initialization stages) ends with the 5-part completion message and an `AskUserQuestion` approval gate, unless its directive carries `construction_policy.human_completion_required: false` (autonomous Construction, or the completion-only close of Construction work the person already approved Unit by Unit), which reports without a question.
7. **Return control to the engine.** After approval, the conductor reports the outcome; the engine atomically updates state, logs completion, and routes to the next stage.

### Dispatched and Hybrid Execution

Three stages delegate their lead work to separate agent tasks. The mob keeps
its lead inline and dispatches only its support agents:

| Stage | Mode | Claude Code Subagent Type | Agent | Reason |
|-------|------|---------------------------|-------|--------|
| 2.1 Reverse Engineering | pipeline | `aidlc-developer-agent` then `aidlc-architect-agent` (2-link chain) | aidlc-developer-agent + aidlc-architect-agent | Deep code analysis produces large intermediate output; the final link writes the artifacts |
| 2.2 Practices Discovery | subagent | `aidlc-pipeline-deploy-agent`, then three parallel spokes, then the lead again | pipeline-deploy + quality + developer + devsecops | Hub-and-spoke discovery keeps evidence perspectives independent before the human interview and lead integration |
| 2.4 User Stories | mob | lead inline; `aidlc-design-agent` + `aidlc-developer-agent` + `aidlc-quality-agent` in parallel | 4 participants | The lead drafts; mutually blind collaborators write contribution files; the lead integrates before the gate |
| 3.5 Code Generation | subagent | `aidlc-developer-agent` | aidlc-developer-agent | Code writing benefits from clean context focused on unit specification |

With collaborators off (every shipped scope except `enterprise`), the directive's `support_agents` is empty and the first three rows run their lead alone: the developer is the pipeline's only link, and no spokes, mob round, or contribution files follow.

Workspace detection (0.2) used to be a subagent. It is now a deterministic rule-based scanner inside `aidlc-utility intent-create`; rules are documented in `aidlc-common/stages/initialization/workspace-detection.md`.

The 6-step process:

1. **Load delivered rules, read stage and inputs.** Apply every ordered
   `load-steering` part before `run-stage`. Use the exact directive paths for
   the stage file and artifacts.
2. **Load conductor-owned context.** A mob directive carries its lead's persona
   in `lead_persona` and the lead's knowledge roster in `inline_context_paths`;
   fully dispatched subagent/pipeline directives carry neither.
3. **Prepare briefs: rules as content, artifacts as paths.** Deliver the
   stage's rules per `stage-protocol.md` § "For subagent stages" step 2; pass relevant artifact paths and task
   instructions. The named
   harness agent config loads persona and knowledge; do not copy either into
   the prompt.
4. **Apply the topology.** Use blind spokes for subagent supports, ordered links
   for pipeline, and blind support contributions plus the bounded objection
   round for mob. After each pipeline return, mint the current-attempt
   `PIPELINE_LINK_COMPLETED` receipt with that link's command in
   `directive.pipeline.record` before dispatching the next link, and resume
   from `directive.pipeline.completed`.
5. **Collect durable output.** The lead owns `produces[]`; dispatched
   subagent/mob supports each write an identity-marked contribution file.
6. **Complete through the engine.** Verify artifacts/evidence and present the
   approval gate.

### Multi-Agent Coordination

Some stages involve multiple agents: a lead agent and one or more support agents. The coordination pattern follows `directive.mode` — the stage's communication topology — and is always orchestrator-mediated:

1. Execute the lead agent's work first, producing primary artifacts.
2. Bring in each support agent per the topology. On an `inline` stage the orchestrator takes on the lead's persona from `directive.lead_persona`, reads every support entry in `directive.inline_context_paths` and adopts those perspectives rather than dispatching them. On `mob`, it takes on the lead's persona, reads the lead's knowledge roster and performs the lead work inline, while each support is a real dispatch. On `subagent` (hub-and-spoke) and `pipeline` (chain), the lead and supports are dispatched: mutually-blind spokes on subagent, ordered enrichment hops on pipeline, and parallel blind contributions plus a bounded objection round on mob (`stage-protocol-ensemble.md`). Every returned pipeline hop is recorded with its command in `directive.pipeline.record` (`aidlc-log.ts link`, already carrying the developer's handoff path, `--repo` for multi-repo chains and `--single` for isolated runs), and repo-scoped reuse rows suppress dispatch for reused stores.
3. Synthesize all agent outputs into the final stage artifacts — dispatched support agents write contribution files (Contribution + Positions, `stage-protocol-collaborators.md`) that the lead integrates; the lead alone edits the `produces[]` artifacts (pipeline links advance them directly); unresolved mob judgment calls surface to the human mid-stage, and maintained dissent is quoted verbatim at the gate.
4. Agents do NOT invoke each other -- only the orchestrator delegates. Authored core and Claude personas enforce this with `disallowedTools: Task`; harness projections use their native tool policy instead where needed. Kiro omits that unsupported Markdown key and excludes the `subagent` tool from delegate JSON/frontmatter allowlists.

Practices Discovery is the gate-ordering exception. Its hub-and-spoke work ends
at an **Approve** / **Request Changes** gate; after Approve, the conductor runs
`practices-promote`. Only that command may commit the affirmed timestamp and
`PRACTICES_AFFIRMED` audit receipt, and the receipt must be fresh for the
current stage attempt before the engine accepts `approved`. Missing, stale, or
failed promotion leaves the gate open and the stage incomplete.

### Two-Link Reverse Engineering Pipeline

Stage 2.1 is the shipped `mode: pipeline` example: with collaborators on, a
two-link chain in which each link advances the work product directly:

1. **Developer (link 1, the lead):** Scans the codebase, analyzes code structure, identifies components, maps dependencies, returns raw analysis.
2. **Architect (link 2, the final link):** Receives the developer's raw analysis and synthesizes it into the 9 codekb artifacts under `aidlc/spaces/<active-space>/codekb/<repo>/` -- the final link leaves the `produces[]` artifacts complete, per the pipeline contract.

Reverse Engineering checks each brownfield repository's shared codekb before
scanning. A verified-current store may be reused by human choice; stale,
unverified, legacy, or intent-mismatched coverage is rescanned. Multi-repo
intents resolve every repository decision before the stage reports or advances.
Each scanned repo has its own receipt chain, one receipt for each link the run
dispatches (two with collaborators on; the developer's alone when they are off);
artifacts without every current-attempt receipt they owe cannot enter or complete
approval.

Over ten or more repositories each link receipt carries `analysed` (`done` of
`total` repositories whose chain is complete in this attempt), the count the
status line shows; `analysed_note` asks the conductor to say the count when it
reaches a new tenth of the set, and the receipt that completes every chain
carries `gate_wait_note` when the report that opens the gate is estimated at ten
seconds or more (`gateEstimateSeconds`, `aidlc-lib.ts`), for the conductor to
say in one line before it runs that report.

### Construction Execution <a id="construction-execution"></a>

New source-producing solo Unit workflows record `Construction Checkpoints:
enabled`, `Construction Iteration: unit-major`, and `Construction Execution:
serial`. Unit decomposition and an included source-producing per-unit stage are
required. With a real non-empty Unit DAG, the default walks one Unit through all
applicable per-unit stages, including Code Generation, before the next Unit.
Runtime order comes from `unit-of-work-dependency.md`; `bolt-plan.md` records
delivery intent rather than replacing the DAG. Preserve an explicit stage-major
choice. Legacy workflows without the checkpoint field retain the first-stage
review, and their late stage approvals come as one question (`approve_together`);
team-owned `unit_gate` uses its own policy.
Design-only, zero-Unit, and isolated runs do not gain a checkpoint ceremony.

Who builds the Units is asked once, as Inception ends. When the step `next`
would route is the first per-Unit Construction step, nothing is built yet, the
Unit DAG has two or more Units and the state records no `Unit Ownership`, `next`
returns `ask_type: construction-staffing` instead: **Just me** runs `state
set-unit-ownership solo`, **Several teams or people** runs `state set-unit-ownership team`
(which switches a stage-major plan to unit-major, a swarm execution to serial
first, with the setters' own records and notices), and the first team step
says how team approvals go. A jump into Construction meets the same rule, and
a line waits past the step that settles the walking skeleton's stance, which
the agent passes through without speaking. Showing the question notes an engine ask mark; once a
human turn is on record after it with no answer recorded, the question is not
put again and the first step carries one line that this session builds the
Units and how to leave them open for a person or a team to take. While no Unit's work has started, an Inception
`run-stage` of such a plan, and a Construction one after the question was passed
over with no pick, carry both setters in `board_note` (`whoBuildsNote`), so a
person who says who builds the Units first, or changes their mind, has their
answer recorded and is not asked it after. Work with
recorded repos in a workspace that is not a git repository is never asked: the
first step carries
`teamsAcrossReposLine` instead, the line the setter's refusal also says. In a
workspace in git, it is asked like any work, and choosing teams records the
home.

With `Unit Ownership: team`, each hand-over between people is an engine ask
when it is due, `ask_type: team-handover` (response route `command`), its
`handovers` naming which: `share` (`teamShareOffer`, before a Unit starts on
a claimless checkout that ran the work, claims open and a remote set: **Share
by direct push** runs `unit share`, **Build them here for now** runs
`next`), `join` and `review` (`teamReviewOrJoinOffer`, on a checkout with no
claim: a Unit published at a commit no merge transaction pinned, and, in a
fresh clone of the work, the Units open to take, in one question; each Unit's
choice runs `unit pin <unit>` or `next --claim <unit>`), `publish`
(`teamPublishOffer`, the claimed checkout's done step, with the Unit: `unit
publish <unit> --commit`) and `push` (`teamPushOffer`, first in the team block,
when a landed commit is not on the remote branch as fetched, `landedNotOnRemote`:
`unit share`). Each is put once in its state: an engine ask mark
(`teamHandoverMarkName`) names the offer and its state (the Unit about to
start, the set of open Units, the HEAD, the published claim commit, the landed
commit) and is written as the question is put, so its **Not now** choice, which
runs `next`, never meets it again; a push the remote refuses clears the share and
push marks. Before deciding walk or board, the team block fetches the claim refs
from the remote (`refreshHomeClaims`, this work's claim refs only, the quiet fetch
the teams' looks use; a remote that does not answer is said in one line before
the walk or board goes on with what this clone last saw).
`claimlessTeamCheckout` is false once this checkout shared the plan
(`teamSharedHere`) or is a fresh clone of work whose claims are open
(`planMadeElsewhere` and `claimsOpenHere`), and the board shows there while Unit
work is left.

Which repos Reverse Engineering reads is asked the same way, once per work
(`reverseEngineeringScopeAsk`). When the step `next` would route is Reverse
Engineering on existing code, not started (no link on record), and the work
records ten or more repos (`MANY_REPOS`) that the person never named, an
attended `next` returns `ask_type: repo-scope`: **Read all N** runs `intent
set-repos --all`, and for **Only some** the agent runs `intent set-repos
<names>` with the names the person gives, which the utility checks against the
workspace. Either answer marks the set as the person's (`repos_named` on the
registry row, as `intent create --repos` does), so it is never asked again; a
request that already said which (all, or named ones) is that answer, and the
question's note has the agent run the command without putting it. A
named set, an unattended run (`AIDLC_UNATTENDED=1`) and a question passed over
(a human turn after its ask mark with no answer) read every recorded repo, and
the step says the cost once. The question, and the step when no question was
put, carry `repo_facts`: the count, the lines of code by git's count
(`codekbSourceSize`, counted once per set and left out when a repo is not a Git
checkout) and the minutes a repository takes at this depth
(`REPOSITORY_ANALYSIS_MINUTES`), which its `estimate_note` has the agent say in
its own words; the line count is also in the question. From two repos the
stage's progress line carries the count.

A change to the work's repos after Units Generation was approved is asked about
the same way, under Guard Policy `strict` only (`unitsReposAsk`, after the two
asks above in both of `routeNext`'s ask chains). `unitsRepoChange` (aidlc-lib)
is its one owner: the repo set Units Generation was approved with is the current
set with every `INTENT_REPOS_CHANGED` row after the latest units-generation
`STAGE_COMPLETED` undone, so an undo leaves nothing pending, and a
`CHANGE_ACCEPTED` row with checkpoint `units-generation` for that pair settles
it. While a pair is pending, an attended strict `next` returns `ask_type:
units-repos` (response route `command`): **They stand** runs `next`, and **Go
back to Units Generation** runs `next --stage units-generation`. Once the ask
mark has a human turn after it, whatever the reply, or under `relaxed` or
`off`, or unattended, `next` writes the one `CHANGE_ACCEPTED` row through
`recordAcceptedChanges`, says its line with the step ("carrying on with its
Units ... You can go back to Units Generation any time"), and clears the mark,
so a later change is asked about afresh. A ledger that cannot take the row
refuses the step with that function's own repair step. Under `relaxed` or `off`
the repo command itself writes the row at the change.
When choosing teams recorded `Home Location` (team work on a remote whatever
repository its code is in, `buildOutHomeLocation`, in a workspace at the top of
a Git repository: its `origin` address, or `local` for work that records code
repos of its own), no question names a team: every Unit is open,
and the next step is the share offer (`buildOutShareOffer`). The home walks the
walking skeleton, a Unit started there with no claim of its own
(`leadBuildsWithoutClaim`, the same reading the take refuses on), and a Unit
the lead asked to build here (`unit assign --here <unit>`, a `UNITS_ASSIGNED`
`Here` row) whose claim is the lead's own take (`leadsOwnClaims`: counted as
walked, never claimed, in `buildOverview`) or was never written; every other
Unit is left for takes (`unitsLeftForTakes`), held elsewhere for the walk, and
the walk skips a Unit that waits, directly or through another, on one of them
not merged yet. Where teams came from a teammate's take of solo work
(`takenFromSoloWork`), the walk keeps every Unit nobody took and puts no share
offer; a Unit the lead's project started before teams were chosen stays with its
walk (`leadBuildsWithoutClaim`), and the rest are left for takes. When none is
left to the walk while a Unit is unmerged, the step is the team board, which puts the approval
rhythm until the lead answers it, while it can still change
(`unitGateRhythmCanBe`, the setter's own rule); a Unit the walk builds first
says it once with its step, before its first approval. Each step of teams building Units that
says where things stand and waits for the person (the board, a turn-down asked
again, a clone where nothing is ready to take) is a
`print` that ends the turn (`lineEndingTurn`): what the person reads rides as
`narration`, the engine's own instruction is the `message`, and any `offers`
ride with it, so every harness's skill acts on it from a fresh chat. Team work
without `Home Location` (the teams were chosen before it was recorded, or the
code is the workspace's own repo with no remote, or its remote holds claims of
it from before) keeps the dispatcher flow. Before a Construction stage the
lead's project runs once every Unit is done, `emitForSlug` puts one question
when this checkout lacks a merged Unit (`catchUpStep`, `reposBehindMergedUnits`):
`unit catch-up` brings each repo level with `bringBranchLevel`, the one
fast-forward the plan's way back uses too.

In a team member's workspace, a plain `next` with no work selected returns
`ask_type: unit-take` when a home with `Home Location` is visible here and the
person has no other unfinished work in the selected space. It is read from
what the workspace already has, with no network: each home's Unit plan and
Unit Progress, the claims git last brought in (or the home's latest
`UNITS_ASSIGNED` row for a Unit whose claim is not here yet), and the builds
in this workspace. Its choices are **Start <unit>** for each Unit the person's
team can take now, **Carry on <unit>** for a build already here (any space),
and **Carry on <work> here, as the lead** when the home's record is in the
selected space, this workspace is the home's own, and this checkout made the
plan (`planMadeElsewhere` over that record's audit is false: its plan rows are
in this checkout's own shard, or, in a person's own worktree of work with a Home
Location, its main checkout's); each runs one command (`unit take`, or `next
--pick`). When nothing is ready to take, the step is the line that says where
each Unit stands, with the offer to carry the work on here as its home, once in
a chat (`offersOnce`), on the same recorded fact, never a match on git
identity; a teammate is offered nothing. The home's work that git copied into a team's
own workspace (its `Home Location` is not this workspace's `origin`) is never
offered to carry on, and `workToPickUp` leaves it out.

A clone holding the lead's record from before teams were chosen (no `Unit
Ownership: team` and no `Home Location` there yet) and that did not make its
plan (`planMadeHere` false) looks where the share puts that work's plan when
the lead names no other repository (`planSharedAtHome`: the address
`planHomeAddress` gives, that work's ref only, one `lookAt` that nobody typed,
so quiet and under its time limit). With an open plan of that work there that
this AI-DLC reads, and no other work here to pick up, a plain `next` with
nothing selected returns what `next --units` returns; a look that fails or
finds none leaves the step as it was, the question to carry the work on.
A clone that holds no record of any work in any space looks the same way at a
bare `next`: `planSharedAtHome` with no work names the workspace's own remote
(`workspaceHomeLocation`; none for a project with no remote or below the top of
its repository) and every plan ref there, counting a plan only when its
plan.json names that repository as its own; with an open one, the step is
`unitsAskedStep`'s, quiet: its Units, or the line that nothing is ready to take
yet, as `next --units` gives them, and the plain step back where it would ask
for an address, say there is nothing to take, fail or refuse a write.

A team's own workspace that holds nothing of the lead's reaches the plan by
the address of the code repository it is shared in, said once: `next
--lead-address <address>` (the agent's exact argument) returns the same
`ask_type: unit-take`, built by the same `unitTakeLook`, read from the plan's
ref fetched into `refs/aidlc/home/<id8>/<key>/plan` (`lookForPlans`); `next
--units` looks at each repository of the workspace the same way, and offers a
plan it found by itself only when it was read from the repository its
plan.json names (`planAtCopy`). A plan whose every Unit is done, or whose
plan.json says `closed`, offers none of its Units (a build of the person's own
is still carried on) and is passed by with nothing said, beside an offer and at
a look nobody asked for. When the plans read offer nothing, `next --units` and
`next --lead-address` answer with one line saying what each is ("Nothing to
take: the plan of <label> in <repo> is closed; every Unit of <label> is done."),
never the ask for the plan's address (`unitsAskedStep`, `nothingToTakeLine`).
Each choice runs `unit take <unit> --plan
<id8> --from <address>`, which reads the plan at that commit
(`planTakeSource`), then starts the build in the active space; a build of it
already here is carried on. An address that starts with `-` is refused before
any git call (`refuseOptionAddress`). Every fetch, push and ls-remote of the
team flow whose repository is an address, not a remote's name, runs without
git's `ext` transport (`gitBytes` through `withoutExtTransport`:
`protocol.ext.allow=never` after the person's own command-scope settings, and
`ext` out of a `GIT_ALLOW_PROTOCOL` list, which git reads over every protocol
setting; a `GIT_CONFIG_PARAMETERS` setting inherited from a git command that
runs AI-DLC is read after them and still wins); a remote by its name is left as
the person's git has it. The plan's reader takes no address with a quote mark
(`isAddress`, for a plan and a moved plan's note), nor does a record's reader
for a pushed repository's address (`recordPayloadAt`). The share stops before
it writes when the plan's own repository has an address `isAddress` refuses
(`writeSharedPlan`, and `planCommit` for every plan write), and leaves such a
listed repository's address out with one line (`planFilesNow`, before a Unit's
record place is chosen, and `planCommit`). The take, clone and
`--lead-address` commands always quote the address, in the form the computer's
shell reads (`quoteCommandArgument`'s `always` form): the opencode plugin
refuses a bare `@` under PowerShell and cmd.exe. After the take each step reads the plan
from the build's own `Home Location`, `Home Work` and `Home Label`
(`planHomeOfBuild`), and `refreshHomeClaims` brings the plan's copy with the
claims, quietly, once per chat, at a build's new stage and, after a look that
could not read it, at the person's next message (a plan that moved to a
repository that does not answer counts as read there: the build carries on from
its copy and looks again at its next stage and at every step once it is
pushed), so a later
plain `next` offers the lead's next Unit (`unitTakeLook` lists the lead's work
known from the builds here) and `buildCloneOffer` offers a likely repo from the
plan's repo list (running `intent add-repo <repo> --url <address>`). The lead's files a build follows (`Lead Project Rules`) are
read where they are (`leadRuleFiles`): in this checkout when the lead's record
is here, else in the plan's `rules/`, named `the lead's <path>` in
`rules_in_context`, so the team's own default memory is never read as the
lead's. Steering, Testing Posture and the take question read through it; a
lead's file that cannot be read never stops the step, which goes on under the
team's own rules and says so once (`leadRulesUnreadLine`). The build's record
keeps the address without a sign-in (`withoutCredentials`). A build's `Home
Location` becomes an address said with `--lead-address` only when the plan
read there names another repository and is not behind the plan in the
build's copy (`planAgainst`: a repository that moved hosts, taken over at the
new place), with one line said once: the moved line where its history holds
the build's plan, the line for a plan shared again where the two have parted;
of two plans of one work that a look finds, the one whose history holds the
other is offered. Where the lead's
address said holds no work built by teams, the step says so; with nothing to
offer otherwise, it goes on as a plain `next`.

A Unit's build is solo work with one Unit: its state records `Unit Build`,
`Home Location`, `Home Work`, `Home Label` and `Home Attempt`;
`resolveBoltDag` returns that Unit alone; the home's Inception stages are
`[x]` with `SKIP`, so per-Unit paths stay per-Unit; `Construction Iteration` is
`stage-major` for the per-stage team rhythm and `unit-major` with checkpoints
for `unit-end`; `Skeleton Stance` is `off`.

When a build has no stage left, `next` returns `ask_type: unit-push` until its
state records `Unit Push: pushed` (written once the result reached the home's
claim; `unsent` when the code went and the result did not, the claim refused
it or was not there, and the ask is then **Send it again**): **Push** runs `unit push`, **Not now** runs
`unit push --later` (then the end carries one line that it is not pushed yet, with the message the push will carry;
**Not now** to **Send it again** says that the Unit's record has no result until it is sent, and nothing more is offered).
A first push that finds the Unit's code in a repository of its own, inside the project or recorded as a checkout
beside it, with nothing else of the Unit's left for the workspace's repository, ends the same way as **Not now** and
asks nothing: its notice says the code is the person's to commit and push there, that the plan still shows the Unit
as theirs, and that the lead can name its pull request as the Unit's build; the chat that heard it is not told again
that it is not pushed yet.
A repo with several remotes and none set for pushing (`pushRemotesToPick`)
turns **Push** into one choice per remote, each running `unit push --remote
<repo>=<name>`.
Before the first push question of a build, `next` writes `<unit>: <work>` into the build's message
file (`aidlc/.aidlc-engine/request-text/unit-push-message-<record>.txt`) and returns a print with no
narration and `commit_message_file`: the agent drafts the message over it in the repos' own style, then
runs `next`. The file's presence is the step's only record; a file it cannot write, a read-only probe, or
a file there but empty, a link or unreadable gives the question at once with `<unit>: <work>` and no flag.
The question then ends with the file's message as `git stripspace` gives it, carries
`commit_message_file`, and every push choice's command gains `--commit-message-file <file>`. While
`unit-push-refused.json` is in the record's `.aidlc-engine/` (each commit the push made, by repo, with the
hash of the message it was given, written as each is made and at a refusal, removed once a push's code
goes), the question says "Its last push did not go through." A retry given the message amends a repo's
HEAD only when HEAD is that repo's recorded commit and no remote holds it (no remote-tracking ref, and
`ls-remote --exit-code` status 2 or a fetched copy without it; any other answer, no amend), and not when it
would only repeat the message the commit was given.
The push's result rides the Unit's record (`result` in its `unit.json`: per repo
the branch, base, heads, changed blobs and patch-id, and the address of a repo the
plan does not list; the outputs the home's later stages read, as files under
`result/` in the record commit's tree; and `own_settings`, the plan settings the
build ran with otherwise than the plan it was taken from, and under `Guards Off`
and `Guards On` the checks its own lists switch from what the plan's Guard
Policy gives them, which the lead's
project reads only by the names and values it knows (`ownSettingsSaid`) and
says in the sign-off question, or once in each chat until the Unit is merged
where the sign-off is off). A Unit's record is in the repository the
plan names for it (`units[].record`), written only by its builder (`recordView`
is the one place a record becomes a view; `createRecordCommit` writes only the
record's own keys). A home with `Home Location`, and a Unit's build, run
`refreshHomeClaims`: one fetch of `refs/aidlc/claims/<id8>/*` in each repository
the plan names for a record, by its address, into AI-DLC's own copies
(`refs/aidlc/home/<id8>/<key>/claims/`, one folder per repository read); main's
flow's claim branches as before, once per chat
(noted in `aidlc/.aidlc-engine/sessions/claims-fetched.json`) and, at the home, again
at each step that shows or acts on the claims (nothing left for the home to
build now, a result to check, a proposal to answer) and, while a team holds a
Unit not done or a Unit left for takes has no claim yet, after each of the
person's messages; the take offer in a clone
runs it for each home it lists, and again at each look while nothing is ready;
on the home's board while a team builds or a Unit waits for a take, at the take
offer and in a build, a look that could not read a repository is taken once more
at the person's next message (one kept in a later second than that look began),
and its line is said with that look's step each time it misses, while a plan that
moved to a repository that does not answer counts as read;
solo work built one Unit at a time (`switchSoloToTeams`) runs it once its Unit
walk has begun (a Unit started, or the step is a per-Unit Construction stage),
never at an Inception step: once when a chat starts and before each next Unit
starts (never after each message inside a Unit), so a teammate's take is heard
and its Unit is never started there too. In a clone with no copy of the work's
records yet (a second computer's fresh clone), the look that says a team's result
past the Unit stages, and the one that sends the lead's approved change, run there
too, once that clone leads the work (`unit lead-here`); in a clone that does not lead
it, the lead's writes to the plan write nothing. Past Unit stages that the move kept
open (its jump row says `Unit Work: kept`, `unitStagesKeptPast`), that look records a
team's merged Unit at whichever step runs, as the walk does on a Unit stage
(`teamHomeClaims`, never where the plan was made elsewhere), settles the Unit stages
once every Unit is done, and holds the catch-up question until then; it says a
result is back but not recorded only where an earlier move skipped the Unit stages. Each of these fetches on a step nobody typed (`quietFetch`) looks
first with an `ls-remote` of the refs it names and fetches only what the remote
has that is not here yet.
That fetch and the merge check's git go through `quietly`, whose env is built
per call from the repo it runs in (`quietEnv`): `GIT_TERMINAL_PROMPT=0`,
`GCM_INTERACTIVE=never`, `GIT_ASKPASS` set empty, `SSH_ASKPASS_REQUIRE=never`,
git's low-speed limits, and that repo's own `core.sshCommand` plus `BatchMode`
and `ConnectTimeout` when it is OpenSSH (any other program, and a `GIT_SSH`
program, is left as it is). A look and an `ls-remote` wait three times as long
as reading that repository has taken lately on this computer, at least 5
seconds (a hosted remote answers in well under one) and at most 30: after one
runs out of time the next waits 30 seconds, after one runs out at 30 seconds
the next ones wait 5 seconds for an hour, and in one step a repository that
ran out of time is not waited for again and 30 seconds is waited at most once
(`quietReadLimitMs`, kept per repository in the step's own workspace, in
`aidlc/.aidlc-engine/sessions/read-times.json`, for the workspace and the
repositories it lists); a fetch or push, which writes in the person's repo,
only at a 120-second ceiling.
Addresses are compared by `gitAddressKey` and recorded by
`recordableGitAddress` (no user or token). When a remote cannot be reached the
last fetch stands, with one line that the board, or the build's news from the
home, may be behind. At the home,
while a team holds a Unit, each step runs `checkTeamResults`: it fetches the
integration branch of each repo of every pushed Unit not yet done (a claim
already `done` is recorded done here, once), runs `unitMergeVerdict` (the last head
is an ancestor; or a first-parent commit after the base holds every changed
blob and none of the deleted paths; or one first-parent commit has the same
patch-id), puts the verdicts on the claim, and once every repo merged records
`UNIT_MERGED` with `Built By` under the per-intent lock, writes the outputs into
the home's record and marks the claim `done`. A newly seen merge is the one
write the home makes for the teams, and the board says it once ("I've told the
teams refunds is merged."); a look with nothing newly merged writes nothing.
The home's Unit Progress shows a
Unit merged that way with every stage done. The share writes the Units the
lead's project has through their gates as done, the slice too, except a Unit
that wrote code in the workspace's own repository that is not yet in the branch
the work merges into (`writesDoneNow`, the rule the look writes by too), and the
look reads the step's own Unit Progress. While a team still holds a Unit and
none is left to the home, the step is the board (`renderUnitBoard`). A
`turned_down` note on the claim reaches the build once, on any step. The lead's
word that a repo merged where the check cannot see it (`unit merged <unit> --repo
<repo> --request-file <file>`) goes on the claim as `said_merged`, and that repo's
verdict reads merged "by your word" from then on (a push after a turn-down
keeps it only for a repo whose head did not change). With `--pull-request <n>` the
lead names that pull request as the Unit's build there (`pull_requests` on the Unit's
word on the plan); the lead's look reads its last head by number only
(`namedPullRequestVerdict`), into FETCH_HEAD, and counts the Unit done once every named
one is merged. Every step at a team home
(the board, and a stage the home builds itself) carries `board_note`
(`teamCommandsNote`, one builder), the commands for those two, sign-off, amend,
`lead-sign-off on|off` and `release`, so the lead's word is
recorded from whatever step the chat is at. Every step at a teammate's own
build of a Unit, a question's too, carries `board_note` (`buildCommandsNote`,
one builder): until its push is made, `unit release <unit>`, which gives it
back whatever question is open; while its code push is due, and where the
clone of a repository it wrote has one remote that is not the plan's address
for it and the push does not go there already (`pushForkRemotes`),
`unit push --remote <repo>=<remote>`, on the push question as an addition to
that choice's command and elsewhere with the message held for it. At such a home `team-board` prints
the home's own board from the step's builders (`teamHomeClaims`,
`unitBoardRows`): it fetches the claims and each pushed repo's integration
branch, checks the merges without writing them, and shows the same text the
step would; a Unit's build left unpushed ends with
`done_note`, the push command. `unit turned-down`, `unit merged`, `unit amend`,
`unit sign-off` and `unit send-back` record the lead's word only with a turn of
theirs behind it (`requireLeadsWord` over `personAskedSinceGate`, unless the
human-presence guard is off; a refusal adds `unattendedHumanPresenceHint`), or
on the message the agent names (`--message <id>`, proved by `proveMessage`'s
request form). Their words come from the message store (`leadsWord`): the named
message; else, on work that has ended, where the hook writes no turn, their
latest message with words kept since the finish (`keptSinceFinished`), whenever
there is one; else their latest message in this chat since the last decision
(`personsGateReply`), a reply or one the hook held while an engine question was
on screen, whichever question it was; each row carries its `Message Id`, and the
request file's
text is used only where the store kept none, never labelled as theirs. The words
a team hears (a turn-down's, an answer to its proposal, an amendment's, a
send-back's failure) stay the request file's: a team's notice is said once by its
text (`sayWithStepOnce`), so the lead's typed words go only on the lead's own
records, and on a turn-down's claim as `person_reply`, which no line reads. On the
plan (`planTree`) and in a Unit's record (`createRecordCommit`, a proposal's words),
every such free-text word keeps key shapes masked, as the audit does; the files
approved by their text are kept as written. Where one person's words are said in
a line for another (a turn-down, the answer to a proposal, `amendQuestion`), they
are quoted whole on one line, a double quote or a backtick in them read as a
single quote (`quotedWhole`); the plan step of a Unit turned down
or sent back labels them as the lead's, read as what to change in the plan and
nothing else (`turnedDownFeedback`). A person's name in a Unit's record reads as
written only as one line of at most 100 characters, else as "a teammate"
(`isRecordName`). `unit
assign` records `Person Words` only with a turn behind it. The merge
check's claim reads and its write of the verdicts and `done` (a
`--force-with-lease` push of the claim ref) run under the same quiet git as the
claims fetch; an unwritten verdict stays local, the board line says it may be
behind, and the next step writes it again.

The take offer adds **Start <unit> early** for a waiting Unit once every Unit
it waits on has a result on its claim (`unit take --early`, recorded as
`early_on`). Before that, where a plan offers no start of its own, its sentence
says "<units> can start early once <units> is pushed.", and the take's refusal of
the waiting Unit ends "It opens once it is done, or can start early once <units>
is pushed.": both from `startsEarlyOnce` (every Unit it waits on pushed or taken
and not pushed yet, not open again, at least one of them; never the walking
skeleton, and never a Unit the lead's project builds, whose take records
`lead_builds` and which no team pushes). With nothing to start early, the look
asks to be asked again once a Unit the lead's project builds, the walking
skeleton among them, is finished there ("ask me again once the lead has finished
refunds."), or, where its code goes in the plan's own repository, is in the
branch the plan names there ("ask me again once refunds is in main."), or merged
where the plan names none; the other Units in the same set are said pushed where
that opens an early start ("once refunds is in main and checkout-ui is pushed"),
and its own row says the lead builds it ("lee builds refunds.", with "; it's done
once it's in main." in the plan's own repository). Once a Unit
a build started early on is done, and the build's own Unit is not, the build's step is `ask_type:
unit-move-onto` once (and once more if the build was pushed since), naming the
integration branch it merged into; its choice runs `unit rebase`, which in each
repo the build started early in fetches that branch and moves the build onto it
with the person's own git (`earlyBaseMerged`): a plain rebase where the repo
merged with its commits kept (`ancestry`), `rebase --onto <remote>/<branch>
<head it started on>` after a squash or a host's rebase, and `reset --keep` for
a branch the person is on that has no commits of its own yet. A rebase git stops
on a conflict is AI-DLC's own, so it is undone at once (`rebase --abort`) and
said in git's words; a git operation of the person's own already under way there
(`gitOperationUnderWay`) is never touched: its finish and put-aside commands are
said (`underWayLine`), and the move is offered again once it is done. When the
push made a Unit's branch in a code repository from where the person was, and
the branch it merges into, as just fetched, changed the Unit's own files
(`mainChangedUnder`), the push keeps an engine mark for that head; the next step
is `ask_type: unit-main-moved` once for that push, and its choice runs `unit push
--merge-main` (`mergeMainIn`): the branch fetched with the person's git, every
repository checked before any is merged, `git merge --no-edit` with their git, a
clash left under way for them (`--merge-main` again finishes it, and so does a
plain `unit push` once nothing is left to resolve, with git's own merge message
or the one given to that push, while that push's mark is kept; `--undo-merge` takes it back out on their word),
then a plain push; nothing of the Unit's is
committed, sent to its record or written in its audit. After that offer, each
step that is not a question carries `board_note` (`mainMovedNote`, one builder)
with that command and `--undo-merge`. Over a teammate's own build that is over
and pushed, each step, a question's too, carries `unit push --merge-main`
whether or not the offer was put, and `unit push --to-fork` only where the
clone of the record's repository has the fork that command pushes to and no
push address of that fork is the plan's address (`forkPlaceOf`,
`forkPushesToPlan`, read from the clone alone, nothing looked for or written);
`--undo-merge` comes with them only once the offer was put. A build whose push
was put off, whose result its record's repository did not take, or that was
turned down or sent
back is not over: it gets the merge command only after the offer, as above, and
never the fork's; the note's look at a turn-down writes nothing. When a take's record
write was refused for want of access (never a host rule on the record's refs
alone) and the person's clone of that record's repository has one remote not at
the plan's address (`forkPlaceOf`), the take keeps an engine mark that the fork
offer is due; the next step drafts the empty commit's message (its own file,
`unit-fork-message-<record>.txt`) and is then `ask_type: unit-to-fork` once,
never in an unattended run, the fork's address printed with no user name or
token. Where one of the fork's push addresses (git's own, `pushurl` and
`pushInsteadOf` applied) is the plan's address (`forkPushesToPlan`), the offer
is not put and `unit push --to-fork` stops before it makes a branch or a
commit, naming that remote. Putting it, or the person's own ask for it in their words
(`ownTurnFor`), is what lets `unit push --to-fork` act (`pushToFork`): the
plan's main fetched with the person's git, the Unit's branch made from it with
`--no-track`, one empty commit only where the branch has none of its own, and
`git push -u` to the fork. On the offer no audit row is written; on their own
ask, the one `QUESTION_ANSWERED` row of their word (`unit-to-fork`) is written
once the push is made. An engine mark named with the head it pushed lets a
later `--replace` lease on it (`lastPushedHeads`) while no `UNIT_PUSHED` row
exists. At the home, each proposal nobody answered (`proposalsWaiting`), in claim order,
makes the step `ask_type: unit-amend` once (noted with an engine ask mark; its
answer counts, `engineAskAnswered`, so the next waiting proposal is asked after
it; an unattended run puts none), with `amend_command` for the person's words and the
path of the proposed text (`writeProposedText`, under the record's
`.aidlc-engine/`). The question says one sentence more where that text is an
earlier one of the lead's, sent over a newer one (`takesBack`).
In a Unit's build, a copy of an approved input that differs from
`approved-inputs.md` and was neither sent nor answered (`changedInputs`) makes
the step `ask_type: unit-propose` once per its text. That question's mark
(`proposeAskName`) is what a turn-down is settled from: `propose` notes it anew
and gives the proposal its time, and the first look after the turn-down takes it
away and, when the copy is exactly the turned-down text, writes the approved one
back (`settleTurnedDown`), but not over the text taken last while it is kept
over a newer one. The proposal names the text its change was made on (`taken`):
the one taken last, or, for that very text kept over a newer one of the lead's,
the newer one. A text that is the same as that one, or as the lead's newest, is
no change to send. With no mark there, or one of another time (another computer
of the builder's), the copy is never written; the same
text there after that look is the team's own edit, so an amendment is put beside it.
An amendment put beside a copy on this computer (`inputsKeptOverNewer`; one that
came there with a clone does not count) makes the step
`ask_type: unit-lead-change` once for each version of the lead's text
(`unitLeadChangeAsk`, noted with an engine ask mark, `leadChangeAskName`), at a
plain `next` (a resume counts as one, and so does the `next` a jump goes on
with) of a build that is not parked where it stands (`parkedWhereItStands`),
where the change, read by whole lines since the text the copy was made on, is
not in the copy already (`leadChangesOverKept`, by `changeIsIn`, the check the
push has for a turned-down text kept over a later change). Once that version has
its mark, the question alone writes the file beside the copy. It is the step
until a reply (`engineAskAnswered`), or until none can have been noted
(`engineAskUnheard`: no hook ran since it was last put, the agent's turn ended
and no turn is on the record since, or none of this chat's messages is on it).
Then a second mark of that version (`-said`) ends it, and one line says that the
build goes on from the copy and where the new text is, while that file is there.
None is put while a proposal of the team for that input waits, in an unattended
run, on a claim the build's take is not on (`takeAside`), or once the Unit is
done, or pushed with its workflow finished. A look that only reads puts none and
gets one already put, so the Stop hook does not send the agent on while the two
are compared. An amendment goes to
the Units whose stages read the input (`teamUnitStageApplies` by Unit kind). `buildClaimNotes` says each note on a
build's own claim once, on any step: a turn-down, the home's answer to a
proposal, an `early_on` Unit turned down, and an amendment, which also
writes the new version into the build's copy and appends `SHARED_INPUT_AMENDED`
for the build's stages that used it, so its own validity check stays quiet and
the line (naming who put the change on the plan, `amendedBy`, and the stage that
used it, or the follow-up offer for a done Unit) comes from the amendment alone
(a pushed build hears it as a fact, with no redo offer).
The line of an amendment put beside the copy of a Unit that is not done is the
exception: `sayBuildNotes` says it only where `leadChangesOverKept` still has
that input, and the step that puts the question puts it in the place of that
line.
`completionReceiptsFromAudit` reads `SHARED_INPUT_AMENDED`
as it reads `STAGE_DEFINITION_CHANGED`. A build whose claim was turned down (and is not done) reads as
work under way again (`reopenTurnedDownBuild` sets `Status: Running`, so the
person's turns in it are recorded and their way back passes the plan-approval
guard), and its end step is `ask_type: unit-turned-down` once (the choice runs
`report --result resumed --choice redo --target code-generation`), then a print
carrying the same choice in `offers`; once Code Generation is approved again
after the last push (`redoneSincePush`), the end offers the push instead, never
the redo. The board carries `offers` (each a question and its choices, with the
command each runs), each put once in a chat: a sign-off still waiting after its
question (the question counts as its offer in the chat it was put in), a proposal
still waiting after its question (the same, in the question's own sentence,
`amendQuestion`, naming the proposed text only where it is already written here),
and the approval rhythm until the lead answers it, while it can still change. A team's result carries the
outputs the home's later stages consume and the files the cross-Unit coverage
check at Build and Test reads of the Unit (`crossUnitCoverageReads`).

Solo work built unit-major whose last per-Unit row is in another clone's audit
shard (`builtFromAnotherMachine`), committed by another git identity
(`lastCommittedByThisPerson`: `user.email`, else `user.name`), is offered, at a
plain `next` with no work selected, at the person's words, and at a plain `next`
or words over that work selected in this chat (`soloElsewhereAsk`; the words and
the selected step once per chat, `take-offered-on-words.json`), as
`ask_type: unit-take` with **Carry on**
(`next --pick`), **Take <unit>** for each Unit not started and not waiting, and
**Follow along** (the dispatcher's `status` for that record); the same person's second machine
gets today's pickup. `unit take` on such work claims the Unit at the
workspace's `origin` and builds it in the home's space; it writes nothing of
the home's state. At the start of every `next`, `switchSoloToTeams` switches
solo unit-major work whose claim refs show a taken Unit (`lookForTakes` lists
the work's claims at its remote once per chat and fetches them only when there
are any): it runs `set-unit-ownership team --teammate-took`, which, when
`readUnitGateRhythm` reads the solo work as once per Unit (checkpoints on),
records `Unit Gate Rhythm: unit-end` in the same write (no message of the
lead's needed: it keeps the rhythm they already had), so the home and the
teammate's build approve the same way; the Units
its own walk finished and approved (a `GATE_APPROVED` of their last stage) read
as done through `unitsBuiltBeforeTeams` in the team progress model, with no
`UNIT_MERGED` (only at a project that records Home Location: main's own team
flow on one repo reads its Units as main does); one whose checkpoint was still open (`unitsBuiltHereGateOpen`)
stays on the home's walk with its one gate at its end (`teamUnitGateStages`),
whatever the rhythm, and main's `unit claim` refuses at a project that records
Home Location; the step carries one line. With `Lead Sign-off: on`, a claim with a result and no `signoff`
(and no turn-down that holds; `signOffReading`) makes the home's step `ask_type: unit-signoff` once (with
`signoff_command`; `leadSignOffAsk`), and past Unit stages a move kept, the step that records its merge asks the
same while a stage is left (`workflowFinished`), at a stage boundary rather than over an open gate; once none is,
the work's end says it waits. The person's message while it is on screen answers it
(`engineAskAnswered`), and `checkTeamResults` records done only after the sign-off.
The sign-off names the Unit's files in each repository as its branch had them (`signoff.files`, `resultFiles`), and it
comes off the view once a pushed result (`viewWithWord`), or a later commit the look reads on the branch or in its merge
(`resultVerdicts`, `resultAtTip`), changed something else, so the question comes once more and says why
(`signedBeforeLine`; `signOff` cleared the question's mark). git's copy of the branch counts only where it is not from
before the last push (`copyIsBefore`), and once git proves a merge only where it has that push as well (`codeWentIn`,
`copyHasPush`); where it does not count, the record stands, or the head of a pull request the lead named where the look
has read it (`resultAtPullRequestHead`). A sign-off with no `files` (an earlier release wrote it, or the lead named a
pull request) holds for the take. A turn-down and a send-back take it off the plan.
`intent delete <name>` (Branch 1b, `deleteStep`) runs the delete handler's read-only look (`aidlc-utility intent
delete <name> --dry-run`) with the yes the command carries (`--yes`, `--expect-shown`, `--message`): when the
command as given would delete, the step runs it; otherwise the step is `ask_type: intent-delete`, whose Delete it
comes back through `next` bound to what was shown (`--expect-shown`), so a changed fact is said and asked again,
and whose Not now runs nothing. Where deleting would lose something for good and the command carries a sign of an
agent's host (a chat's id on it, or a host's mark on its environment: `carriesAgentHostSign` in
`aidlc-record-core.ts`), the yes is the person's own (`personsYesRefusal` in `aidlc-utility.ts`), and a message the
agent names is their yes only as their answer to the question shown: named on the question's own command, with its
`--expect-shown`, and sent since the question was last shown, by its turn's place in this clone's record or, with no
turn of it there, by its own time (`answersEngineAsk` in `aidlc-message-store.ts`), so an earlier request does not
stand in for it where the record can tell. A Delete it that comes back with no message of theirs named gets a step
naming the messages of theirs the agent can name
(`requestMessageStep`), to come back with `--message <id>`, and the question again when none can, led by a line
saying no answer of theirs is on record; when none of those messages is their pick, the step has the agent run
`next intent delete <name> --asked-again`, whose question is led by a line saying their answer could not be found
in this chat (a changed fact's own line leads instead; with nothing to ask, it deletes as without the flag); a
typed `--yes` skips the question when it is the chat's latest line, and
any other `--yes` is asked about. With neither sign (a terminal of their own, cron, CI, a script), `--yes` deletes.
Any other word after the name goes to the agent.
A change on the plan the lead's checkout did not write (`planChangeAt`) makes the home's step `ask_type:
lead-plan-change` once per tip, with Not now, which runs nothing: its answer counts (`engineAskAnswered`), an
unattended run puts none, and `planEndsOwed` asks it once at the plan's end, by its mark. While it waits, the
board, team-board and status say so under the Units (`planChangeWaitsLine`), the work's end says it once, the
board's note names both answers with the tip, and the board offers it once in each later chat, each choice with its
detail. The commits under a `plan-out-<tip>` mark are not asked about again (`planTakenOut`), and the Keep of a
newer change says they stay too.

When skeleton-on applies, the first DAG Unit must be planned as the smallest
working integrated slice. It completes its applicable per-unit stages before
later Units even under stage-major. The engine then emits a `run-stage` with
`construction_checkpoint`: `{kind, unit, stages, fingerprint, ready, verified,
approved, human_required, verification_command, command_authorized, errors,
proof_path}`, plus `rereview` (`{stage, reviewer, iteration, command}`) when only
the Unit's reviewed code or documents changed since their review under Guard
Policy `strict` (under `relaxed` and `off` the change is accepted and an approved
Unit stays approved), and `rechecked` (`{verdict, approved_before, changed}`)
when the current review is that re-check. A `rereview` with `unfinished`
(`no-verdict` or `not-ready`) names the request that finishes the Unit's own
review instead; after the person's "approve it as it is" (`verify
--over-unfinished-review`, any Guard Policy but a team-locked `strict`), `review_not_finished`
(`{stages, approved_in_words}`) says their words are the approval, so `approve`
runs with no question. After their "approve it as it is" over a check that ran and did not pass (`verify
--over-failed-check`, the same Guard Policies), `verify`'s own result carries `check_not_passed`
(`{approved_in_words}`) and `next_step`, the `approve` to run at once, while `verified` stays false and the
directive is unchanged. For stages whose review ended in the reviewer module's
NOT-READY fallback (no reviewer gave that verdict) it carries `{stages, question}`,
the one approval question, under every Guard Policy, with readiness unchanged. A `rereview` with
`first` is the first request of a Unit review never asked for in this run of the
Unit's work (a jump back or a reopen starts a new run), at the pass `log review`
expects, under any Guard Policy. `verification_command` is the full canonical recorded command,
never an abbreviated display label. A skeleton checkpoint requires an actual end-to-end project check,
current artifact/source/attempt-bound proof,
and a real human approval. An ordinary Unit checkpoint requires verification
and follows the recorded completion approval policy. A first design-stage review
is not evidence of a shipped skeleton.

Every `invoke-swarm` carries `verification_command_authorized`: whether the
intent's Construction Verification Command is authorized now. On Kiro (Kiro IDE
and Kiro CLI v3), when it is `false` and the batch's plans are approved
(`plan_approval.status: approved`), the conductor asks for the command before
the batch's initial `prepare`, so the answer does not fall between the workers
and their reviewers. When the command is still not authorized at `check`, the
swarm binding's own `check` step obtains it.

The intent's `Construction Verification Command` is recorded during Delivery
Planning or, if the human defers because no runnable check exists, at the first
checkpoint (on Kiro IDE and Kiro CLI v3, before a side-by-side batch's initial
`prepare`, as above).
Before presenting the command, write it to
`<record>/verification-command.txt` with the harness's file-write tool
(Write/edit), never a shell `echo` or heredoc. Repo-derived command text must never
be interpolated into a shell line, where substitutions could execute before
approval. Both `log decision` and `log answer` take
`--checkpoint verification-command --command-file verification-command.txt` and
find the session they run in. Run `log decision` **before showing the question**;
after showing it, end the turn and wait. Keep an already-pending matching
question rather than registering it again after the person's reply.
Copy the complete canonical command exactly from the `command` field in the
`decision` tool's JSON output into the verification-command question's code span;
never abbreviate it. Choose a delimiter that preserves any command backticks.
The human can also open `<record>/verification-command.txt`. The canonical
command is a nonblank single line of at most 1024 characters. Control characters
and display-spoofing characters (Unicode format characters, including zero-width
and bidi controls, line/paragraph separators, and no-break space U+00A0) are refused.
The human's **Approve** / **Request Changes** reply binds the answer to the
canonical command digest, in the chat that asked or in a new one while it is the
newest question asked. Only **Approve** authorizes the receipt; an unrelated
reply, **Request Changes**, or a reply to another question does not. Never write `--details "Approve"` unless the human chose it; only then
run `state set-construction-verification-command --command-file verification-command.txt` to write the matching Runtime State
field. The latest current-workflow `VERIFICATION_COMMAND_RECORDED` receipt is the
authority, not the field alone. In an attended run the command runs only in a copy of the
project where the person approved it (see `VERIFICATION_COMMAND_RECORDED` in the
[state machine reference](12-state-machine.md)); in another copy the person is
asked once first, and `verification_command` names it. When `command_authorized: false`, route to that
question before any `verify`, even under autonomy, then re-run `next`. Its
`gate_note` carries that same registration and answer sequence with the current
install's commands. Every
Unit/batch checkpoint reuses the authorized command; changing it requires a new
receipt and typed setter, never generic `state set`. The approval question shows
"Verified with `<full command>` (exit 0)", using the complete canonical
`verification_command` from the tool output without abbreviation. Version-3 proofs
store the command's SHA-256 and full canonical command as the display label;
older proofs require re-verification.
The verifier records a tool-owned `CHECKPOINT_VERIFICATION_RECORDED` receipt
alongside the proof file, and approval requires that receipt; a hand-written
proof file cannot verify a Unit. On a checkout with no proof file at all (a
fresh clone, another machine), that receipt stands in for the proof of a Unit
already approved whose evidence is unchanged, so nothing runs again.

**Route metadata before generic gates.** The conductor handles `unit_gate`
through the team path, then `swarm_checkpoint` or `construction_checkpoint`
through their checkpoint commands before body/reviewer/settle handling. It never
regenerates a finished Unit because the directive says `run-stage`. Checkpoint
approval/rejection returns to `next`, not whole-stage report-approval. A
`rereview` is run at once, without a question, and the re-checked checkpoint is
one approval question with no learnings question. Other missing/stale
evidence is repaired through its owning review/receipt procedure, consulting the
human as needed; verification must never be invented. The
[checkpoint commands](../guide/12-cli-commands.md#aidlc-engine-bolt-checkpoint-verify-and-approve-a-completed-unit)
show the exact action forms.

Only after `verify` reports `verified: true` and the current checkpoint has
`ready: true`, open the human Unit/skeleton approval question with
`aidlc engine bolt checkpoint --action ask --unit "<unit>" --kind <unit|skeleton>`;
`ask` refuses an unready or unverified checkpoint. For a human batch question,
only after status reports `ready: true`, run
`aidlc engine bolt swarm-checkpoint --action ask --batch <N> --units "<Units>"`.
Then present **Approve** / **Request Changes** and wait, unless `ask` returns
`earlier_reply`: the person's words in that session after the Unit's review was
asked for, and before any other question was asked, are the reply, so run the
action they chose without presenting the
question (or present it when they answer nothing). When `ask` returns
`left_out` (the Unit's `Deferred` traceability items: what the person asked to
leave out of its build), `changed_files` (the files the person brought that the
build changed or deleted, with the way back) or `check_offer` (a stage's review
passes are spent and its reviewed work changed after the last review), say each
line just before the question. `ask` also returns, in `change_notices`, the line
naming the review points a plain Approve leaves open (`unitQuestionLine`), or
leaves that line, in Claude Code's terminal, to the question box, which shows it
under the question, or to the shell hook when it does not fit there
(`unitLineGoesInBox`); with `earlier_reply` `ask` says no such line. The line that
waits on stages Construction finished over open points (`keepLeftOpenLine`) is left
to this checkpoint by its step: it goes without each stage of the Unit whose every
point this line names (`leaveNamedPointsToQuestion`), and what is left of it comes
with `ask` too, or with a `verify` that does not pass; where a hook shows such
lines, it stays kept for the hook instead. The human's reply
to this checkpoint question authorizes the action the conductor reads from it, in that chat or a
new one: with no question of its own, a new chat's reply is kept for the
checkpoint question another chat asked, while it is the newest question asked
and still open. An unrelated reply, the agent's own words, or a reply to a
different question does not. These commands find their own session; never pass `--user-input`
the human did not choose. Consent is one-shot and bound to the
current checkpoint fingerprint, verification proof ID, and authorized command
digest (batch questions bind the fingerprint and per-Unit `Command SHA-256` set).
Re-running `verify` or swarm `finalize` withdraws every open checkpoint question
and captured checkpoint response for this intent, in any session. Re-verify,
confirm `verified: true` (batch: `ready: true` after source landing), and ask again;
an older response cannot approve the new evidence. Automatic approval
(`human_required: false`) needs no `ask` and no `--user-input`; human rejection
always needs this verified question-and-answer flow.

A normal `run-stage` may also carry `construction_policy` with `iteration`,
`execution`, `autonomy`, `offer_autonomy`, `human_completion_required`, and `completion_only`.
When `completion_only: true` and `human_completion_required: false`, Unit
approvals already cover the work: skip body, questions, reviewer, and learnings
prompt; report `awaiting-approval` then `approved` without `--user-input`, then
`next`. Otherwise run the emitted body and required reviews, and use
`human_completion_required` for its routine completion question. An unfinished
per-Unit iteration still writes its Unit receipt and calls `next`. While
`plan_approval` is on, Plan Approval remains human-required under every
completion policy (with it off, as poc and express ship, a ready plan goes on
and records `PLAN_APPROVAL_SKIPPED`). Code Generation declares no summary
confirmation: Plan Approval is its confirmation. The emitted
`directive.ceremony.summary_confirmation` says `on` only when the stage owes
a summary under the shared gate/logger check, including its stage declaration,
scope or intent setting and Construction autonomy. Disabling the summary
confirmation check does not disable the question; the step ignores only that
enforcement switch. Its ceremony
note, agent brief and summary protocol module follow that effective value.

**Autonomy offer.** `offer_autonomy: true` offers **Continue automatically** /
**Review each checkpoint**, mapped by `bolt set-autonomy` to `autonomous` /
`gated`, then returns to `next`. Skeleton-off offers at Construction entry;
skeleton-on offers after the real skeleton checkpoint. A known choice is never
prompted again. Explicit on-demand requests remain valid during Construction;
escalation needs a fresh human turn. Autonomy waives ordinary completion questions,
not skeleton approval, Plan Approval, verification command selection, enabled
summary confirmation, or failure stops.

**Execution choice.** Eligible new source-producing solo Unit workflows select
serial execution independently of
autonomy. Explicit `Construction Execution: swarm` requires stage-major and
supports gated or autonomous batch completion. Unit-major stays serial and refuses
a contradictory swarm setting. Without the execution field, legacy workflows
retain their existing autonomy-based swarm route. An approved inline Unit is not
repeated in later swarm batches. While `plan_approval` is on, every emitted
swarm Unit still needs initial Plan Approval; when several Units' plans are ready together the engine asks one
question for all of them and records one approval per Unit. After approval,
plan, test instruction, and Testing Contract edits for the same target and
attempt follow the effective plan-approval fence: lowered permits continuation,
on asks again. Other code moving never asks again, except the person's own files
under `strict`: prepare then refuses until the plan is approved again, and the
source landing refuses the same change until it is undone or Guard Policy is
`relaxed`. The original human approval evidence remains intact.

**Initial prepare requires committed approved source.** For protected Code
Generation in either legacy autonomy or new checkpoint workflows, the approved
parent application source must be committed and reproducible. Initial prepare
validates the entire Unit set read-only before creating a worktree. Uncommitted
approved source produces an actionable commit-and-retry refusal with no orphan
child. This makes committing the approved inline skeleton source an explicit
step before a later parallel batch; an autonomy grant does not authorize an
automatic commit. While Plan Approval is on, the current approval must still bind the source used.

After a swarm batch settles, `swarm_checkpoint` carries `{batch, units,
fingerprint, ready, approved, human_required, errors}`. It is handled before
`swarm_settled` and ordinary body logic. Guided completion presents **Approve** /
**Request Changes**; automatic completion omits `--user-input`. The checkpoint
must be ready, and approval returns to `next` before another batch. It never
completes the whole Code Generation stage on behalf of unbuilt batches.

After a batch Request Changes, the emitted `resume_existing: true` uses
`prepare --resume-existing`. If the rejection retired the prior approval, obtain
fresh Plan Approval for that revision. Once that actual approval exists, retries
for the same intent, target, and attempt retain it and may use lowered-fence
postapproval continuation. `execution_allowed: true` (exit 0) permits that
continuation even with `ok: false`; it does not restore approval from an older
attempt. A surviving child keeps its source while prior metadata is archived.
If native source landing removed the child, verified landing evidence permits a
fresh fork from the already-landed parent source, retaining the revision and
its actual approval evidence. A missing child without that evidence is refused. Do not assume
all post-merge children are preserved, or substitute initial prepare for a
rejected-batch resume.

The engine-driven per-unit loop for the design stages (3.1–3.4) and serial code-generation hands the conductor concrete Unit paths with `gate: false` while work remains. On an explicitly selected stage-major walk, the four inline design stages may also carry `directive.wave`: complete per-Unit entries across implementation batches, derived from one cache-validated, self-healed DAG snapshot. Each entry identifies its Unit and kind, present/absent consumes, all produces, the kind-applicable required produce subset, Unit-local memory path, build state, completion-receipt state, and paired fingerprint-bound review state. The conductor never reads or reconstructs the DAG.

A builder cannot talk to the person, so before a batch's wave goes out, each Unit it will build gets one per-Unit step in the chat with `questions_only: true` (the stage file's QUESTION-ONLY mode): the conductor asks that Unit's questions, confirms their summary when the summary is owed, writes none of the Unit's documents, and runs `next`. These steps come one Unit at a time in batch order, and the wave follows once every building Unit's summary confirmation is recorded in this attempt (with no summary owed, once its questions file has every answer in, which a Unit with nothing to ask writes too). A serial `unit start`, `pause` or `resume` on that step is refused the same way as on the wave.

Wave builders inherit the parent directive's stage metadata, inline persona/knowledge roster, context warnings, accumulated steering content, and effective review class. They use only their entry's paths, write from its `questions_file` (the stage file's ARTIFACT-ONLY mode) and ask the person nothing, and do not enter the serial single-active-Unit lifecycle. Instead, after build and paired review settlement, `aidlc-state.ts unit complete --wave` verifies the live entry and emits `UNIT_COMPLETED`; each builder's notes stay in its own `entry.unit_memory_path`, and the parent's `memory_path` is the diary of the Unit it names. The stage gate waits until every applicable Unit has artifacts, valid summary confirmation, terminal review evidence when required, and a completion receipt. Code-generation remains excluded because it writes the shared workspace and carries a mandatory Plan Approval hard stop. Unit-major iteration remains serial. See `stage-protocol-wave.md` § "Per-unit batch waves" for the full contract.

Waves with the learnings ritual off create no Unit diaries.

Code Generation failure handling is **halt-and-ask** and runs regardless of autonomy mode:

- Solo Code Generation failure: halt, emit `BOLT_FAILED` on the swarm/worktree path, present retry / skip / abort.
- Parallel batch partial failure: wait for all parallel Tasks to return, preserve successful Units' artifacts on disk, emit `BOLT_FAILED` with `Succeeded=[names]`, present the same choices scoped to the failed Unit. Retry re-runs only the failed Unit; the batch siblings stay `[x]`.

This example uses the source-producing solo Unit default (unit-major and serial),
skeleton-on, summary confirmation enabled
(`directive.ceremony.summary_confirmation === "on"`), and an explicit
automatic-completion choice after the skeleton:

```mermaid
sequenceDiagram
    participant U as User
    participant C as Conductor
    participant E as Engine
    C->>U: First Unit questions, summary and Plan Approval
    U->>C: Confirm summary and approve the plan
    C->>E: Complete applicable design and code work with review receipts
    E->>C: Skeleton checkpoint for the integrated first Unit
    C->>E: Verify real end-to-end project check
    C->>U: Approve the working integrated slice?
    U->>C: Approve
    C->>E: Approve skeleton checkpoint, then next
    E->>C: offer_autonomy true
    C->>U: Continue automatically or review each checkpoint?
    U->>C: Continue automatically
    C->>E: set-autonomy autonomous, then next
    C->>U: Next Unit summary and Plan Approval
    U->>C: Confirm summary and approve the plan
    C->>E: Build, review, verify and auto-approve ordinary Unit
    C->>E: next after the last Unit approval
    E->>C: Remaining stage gates recorded, then the next real step
```

<!-- Text fallback: With summary confirmation enabled, build the integrated first Unit through its applicable design and code stages, keeping human summary confirmation and Plan Approval. Verify and obtain human skeleton approval before offering the autonomy choice. Continue serially with each next Unit's human Plan Approval; automatic completion may approve verified ordinary Units. After all Unit approvals, the next `next` records the remaining stage gates itself and returns the next real step. -->

State and audit safety under parallel dispatch: `aidlc-audit.ts` uses mkdir-based locking so concurrent appends are safe. Lifecycle writes happen only after all required Task results return and the conductor reports one outcome; the engine serialises the internal state transition. No state-race risk.

---

## Stage Advancement Protocol

State transitions are engine-owned. The conductor reports outcomes through
`aidlc-orchestrate.ts`; the engine invokes its internal state transition to
update the state file, emit lifecycle audit rows, and route atomically. See
[State Machine](12-state-machine.md) for the canonical workflow / phase / stage
state diagrams and full audit-event taxonomy.

### Stage Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Pending
    state "[ ] Pending" as Pending
    state "[-] Active" as Active
    state "[?] AwaitingApproval" as Awaiting
    state "[R] Revising" as Revising
    state "[x] Completed" as Completed
    state "[S] Skipped" as Skipped

    Pending --> Active : engine route / STAGE_STARTED
    Active --> Awaiting : report awaiting-approval / STAGE_AWAITING_APPROVAL
    Awaiting --> Completed : report approved / GATE_APPROVED + STAGE_COMPLETED
    Awaiting --> Revising : report rejected / GATE_REJECTED + STAGE_REVISING
    Revising --> Awaiting : report revised / STAGE_AWAITING_APPROVAL
    Pending --> Skipped : scope composition / STAGE_SKIPPED
    Active --> Skipped : report skipped / STAGE_SKIPPED
    Revising --> Skipped : report skipped / STAGE_SKIPPED
    Completed --> [*]
    Skipped --> [*]
```

The orchestration engine owns every transition above. The conductor reports outcomes and never writes checkbox states, calls state lifecycle verbs directly, or emits stage/gate/phase audit events via prose.

### When a stage completes (user approves via the gate)

1. **Run completion verification** - check artifacts exist on disk, guardrails respected. This is a correctness check, not a state transition. This is also enforced deterministically: `approve` refuses a gated stage whose declared `produces` artifacts are missing (unless `AIDLC_SKIP_ARTIFACT_GUARD=1`), so a stage cannot be marked complete without its outputs (#366). Per-unit Construction stages are verified by the swarm referee instead.

2. **Enter the gate**: `aidlc engine orchestrate report --stage <slug> --result awaiting-approval`. When no review was asked for in this attempt, the report first runs the stage's advisory gate checks once (`completionChecksStep`, as the review request does): when one reports findings it opens nothing and returns the agent's step, naming them and the same report. Before the state transaction opens, the engine fires each gate-bound sensor once per existing declared deliverable (`upstream-coverage` and `claim-sources` once per output folder; at Reverse Engineering, `required-sections` and `upstream-coverage` once for the stage over every repository's files) when a person will answer the gate; a gate the engine approves itself under Construction autonomy fires only its blocking sensors, since advisory evidence has no reader there. A blocking binding requires a verified pass; findings, unavailable execution, malformed verdicts, and timeouts refuse the transition. To override interactively, first record and present the separate `Fix findings` / `Override blocking sensors` decision through `aidlc-log.ts`, wait for and record the exact human answer, then retry with `--override-blocking-sensors --user-input "Override blocking sensors"`. Autonomous runs cannot override. Otherwise the engine marks `[-]` → `[?]`, emits `STAGE_AWAITING_APPROVAL`, and makes `/aidlc --status` show "Awaiting your approval on \<stage\>".

3. **Present the approval gate** (AskUserQuestion).

4. **Record the user's response**:
   - **Approve** -> `aidlc engine orchestrate report --stage <slug> --result approved --user-input "Approve"` (`--user-input` is the choice as the conductor read it, recorded as passed; `--message <id>` names the one message of the person's it read it from; a `config set` flag such as `--plan-approval off` is a setting the same reply asked for, written first on that message). Emits any missing gate row, then `GATE_APPROVED` + `STAGE_COMPLETED`, and advances. Refuses with a missing-produced-artifact error if the stage's `produces` outputs are absent.
   - **Request Changes** -> `aidlc engine orchestrate report --stage <slug> --result rejected --user-input "Request Changes"` (a reply that says what to change is its own feedback; otherwise add `--reason '<feedback>'`). The engine emits `GATE_REJECTED` + `STAGE_REVISING`, marks `[?]` → `[R]`, and increments Revision Count. Under solo unit-major Construction, when `--unit` names the Unit on its step and the walk would otherwise hand back only review or completion (or would after resuming a paused Unit), the report prints the Unit-scoped `aidlc-jump.ts reopen ... --via change`, whether the Unit is live or paused. The report records no rejection itself; the reopen records the person's recorded chat message as the change, and `--reason` on the report does not reach it. If the Unit is paused with work still to do, the report prints `aidlc-state.ts unit resume` instead so the change is made on the step without recording a rejection.
   - After re-running work for a `[R]` stage, call `aidlc engine orchestrate report --stage <slug> --result revised` to re-enter the gate (re-runs gate sensors, emits a fresh `STAGE_AWAITING_APPROVAL`, marks `[R]` → `[?]`). The approve-time unrecorded-revision backstop uses the same sensor enforcement before recovered re-entry; a blocking result leaves the durable state at `[R]`.

5. **Advance to the next stage**: the approval report in step 4 also advances. The engine derives the next in-scope stage from the state file's EXECUTE/SKIP suffix (set by `init`) plus the compiled scope grid (`scope-grid.json`). It marks `[x]` on completed, `[-]` on next, updates Current Stage / Lifecycle Phase / Active Agent / Next Stage / Last Completed Stage / Last Updated / Completed count, and emits `STAGE_STARTED` for the next stage. At a phase boundary it additionally emits `PHASE_COMPLETED` + `PHASE_VERIFIED` + `PHASE_STARTED` atomically.

   The tool is idempotent — replaying `advance <slug>` a second time returns `{replay: true}` without re-emitting events.

6. **If this was the last in-scope stage**: the same `report --stage <slug> --result approved --user-input "Approve"` call marks `[x]`, sets Status=Completed, and emits `PHASE_COMPLETED` + `PHASE_VERIFIED` + `WORKFLOW_COMPLETED`. Present a completion summary.

7. **Transition tasks**: mark the old task `completed`, set the new task `in_progress` with `activeForm: "Running <Next Stage> [slug]"`. The `[slug]` suffix triggers the PostToolUse hook that syncs statusline fields.

### Phase Boundary Verification

At phase transitions (ideation to inception, inception to construction, construction to operation), the state transition the conductor's `report` triggers emits PHASE_COMPLETED + PHASE_VERIFIED + PHASE_STARTED; intent creation writes the same three for Initialization, and the conductor never calls `advance` itself. PHASE_VERIFIED records the crossing, not a check: the traceability check from `.claude/knowledge/aidlc-shared/verification.md` runs only in Approval & Handoff, Delivery Planning and CI Pipeline (each writes `phase-check-<phase>.md` before its report), so a plan without that stage crosses with no check. When the check in Delivery Planning or CI Pipeline leaves a finding open, or CI Pipeline finds a traceability file missing, the conductor stops the transition and goes back to the owning stage; Approval & Handoff has no such rule.

---

## Task Tracking

The orchestrator uses Claude Code's TaskCreate/TaskUpdate/TaskList tools to maintain a visible progress sidebar throughout the workflow. Other harnesses map these steps onto their own plan or todo tool, as their skill says. In a session that offers neither, the agent skips the sidebar silently.

### Stage-Level Tasks

Tasks are created at the stage level -- one task per stage in scope. Tasks exist only in the Claude Code task sidebar (NOT stored in the state file). If task IDs are lost after context compaction, they are recovered via `TaskList` using subject-based lookup.

### Task Creation Timing

Tasks are created in phase batches:

- **INITIALIZATION**: All Initialization stage tasks (workspace-scaffold, workspace-detection, state-init) created before `aidlc-utility intent-create` runs. The tool completes all three stages in one call; tasks flip to completed after the tool returns.
- **IDEATION**: All Ideation stage tasks created before stage 1.1 begins.
- **INCEPTION**: All Inception stage tasks created before stage 2.1 begins.
- **CONSTRUCTION**: Tasks created from the compiled scope graph and the Unit DAG in `unit-of-work-dependency.md`. Per-unit stage tasks are created for each unit, plus cross-cutting tasks. `bolt-plan.md` is planning, not the task source.
- **OPERATION**: All Operation stage tasks created before stage 4.1 begins.

### Per-Unit Task Naming Conventions

| Phase | Pattern | Example |
|---|---|---|
| Initialization | `"Initialization - [Stage Name]"` | `"Initialization - Workspace Scaffold"` |
| Ideation | `"Ideation - [Stage Name]"` | `"Ideation - Intent Capture"` |
| Inception | `"Inception - [Stage Name]"` | `"Inception - Requirements Analysis"` |
| Construction (per Unit) | `"Construction — [Stage Name] (Unit: [unit-name])"` | `"Construction — Functional Design (Unit: notification-core)"` |
| Construction (per-Unit code gen) | `"Construction — Code Generation (Unit: [unit-name])"` | `"Construction — Code Generation (Unit: notification-email)"` |
| Construction (cross-Unit) | `"Construction — [Stage Name]"` | `"Construction — Build and Test"` |
| Operation | `"Operation - [Stage Name]"` | `"Operation - Observability Setup"` |

### Skipped Stage Handling

For stages marked SKIP in the execution plan, the orchestrator creates a task but immediately marks it completed with a skip description. This ensures the sidebar shows the full stage set with clear skip annotations.

### MANDATORY Status Line Updates

Before executing ANY stage, the orchestrator MUST:

1. Mark the previous stage task (if any) as `completed`.
2. Activate the current stage task as `in_progress` with `activeForm` set to `"Running [Stage Name] [slug]"` (the state-sync hook needs the trailing slug).

The task MUST be `in_progress` for the `activeForm` spinner to display. This update must happen BEFORE reading the stage file.

---

## Deliberate Deviations

The following intentional differences from the upstream `aidlc-workflows/` reference and the v2 framework spec are recorded here to prevent future "fix" attempts.

| # | Deviation | Reference | Implementation | Rationale |
|---|-----------|-----------|----------------|-----------|
| 1 | NFR artifact granularity | 2 files each | 6 NFR Requirements + 6 NFR Design files | Finer granularity improves traceability |
| 2 | Plan/question file co-location | Flat centralized pattern | Co-located with stage artifacts | Improves discoverability |
| 3 | Infrastructure Design consolidation | 2-3 files | 3 files: consolidated `infrastructure-specification.md` (deployment + services + shared) + dedicated `monitoring-design.md` + `cicd-pipeline.md` | Tabular infra spec; monitoring/CICD stay separate for Operation-stage consumers |
| 4 | Inline questions | All questions in files | `AskUserQuestion` for 1-3 simple options | Claude Code's structured UI |
| 5 | Architecture Decision Records | Not present | Rationale/Alternatives-Rejected captured in `components.md`, with the ADR log in `decisions.md` (Domain Design) | Architectural traceability |
| 6 | Welcome message | Longer Unicode-based | Shorter, ASCII-safe; rendered via `companyAnnouncements` in `settings.json` (not a stage) | Fixes reference's own ascii-diagram-standards violation |
| 7 | RE rerun guard | Uses cached artifacts | Verifies scope/fingerprint, then offers reuse or rescan | Prevents stale or silently narrower analysis |
| 8 | Session resume | File-based `[Answer]:` tag | Carries on at once on re-entry or `--resume`, no resume menu; a redo, jump or fresh start is the person's to ask for | No question before the work the person came back for |
| 9 | Clarification questions | Separate files | Handled inline | Typically 1-2 targeted queries |
| 10 | Audit log writes | Hand-written single format | Tool-owned event taxonomy; free-form Error / Recovery / Change Request notes go through `aidlc engine audit append-raw`, and a PreToolUse guard refuses direct shard writes | The agent does not write the trail itself, but a commit can change it: whoever can push can change a shard ([Who can write the shared records](01-architecture.md#who-can-write-the-shared-records)). Post-hoc analysis |
| 11 | Tri-mode question flow | File-based only | "Guide me" / "I'll edit the file" / "Chat" | Accommodates different preferences |
| 12 | Delivery Planning | Workflow Planning (stage selector) | Renamed; adds work breakdown analysis | More actionable Construction planning |
| 13 | State file naming | `state.md` | `aidlc-state.md` | Hooks hardcode path; changing breaks scripts |
| 14 | Rules in the memory layer | Multiple rule files | The space memory files (`org.md` holds working practices, walking skeleton, testing, Guard Policy, deployment, code style and guardrails; `team.md`, `project.md`, phase files), delivered to each stage in its rule bundle | Avoids context bloat in non-AI-DLC conversations |
| 15 | Scope-to-stage mapping location | In rules | File-authored: `.claude/scopes/aidlc-<name>.md` (identity) + per-stage `scopes:` frontmatter (membership), transposed at compile into `scope-grid.json` (the runtime source the engine reads) | Scope is a file-authored primitive; no `scope-mapping.json`, no SKILL.md-resident routing |
| 16 | Agent tool access | Scoped restrictions | No authored persona carries a `tools:` list, so on Claude Code each inherits the session toolset, `Task` denied | Other harnesses project the personas to their native tool lists (row 17) |
| 17 | No nested delegation | Agents can delegate | Authored/Claude personas deny `Task`; other harnesses project the same boundary to native tool policy | Prevents cascading subagent chains |
| 18 | Flat agent location | `.claude/agents/aidlc/*.md` | `.claude/agents/*.md` | Matches Claude Code standard discovery |
| 19 | Agent memory | `memory: project` defined | Omitted | Not a supported Claude Code frontmatter field |
| 20 | Design-agent support additions | 1.6, 2.5 only | Added as support to 2.4, 2.6 | UX-informed development |

---

## Error Handling

### Subagent Failure Retry

When a Claude Code Task tool call fails:

1. **Retry once** with a reduced context prompt (summarize inception artifacts, pass only current unit's design artifacts).
2. **If retry also fails**, offer two options: "Run inline" (execute in orchestrator conversation) or "Skip and revisit" (mark incomplete and continue).
3. **Log the failure** using the Error format in the `audit/` shards.

### State Corruption Recovery

If `aidlc-state.md` exists but cannot be parsed:

1. Create a backup (`aidlc-state.md.bak`).
2. Scan the intent's record dir for artifact evidence to determine which stages actually completed.
3. Rebuild the state file from artifact evidence.
4. Inform the user: "State file was corrupted. Rebuilt from artifacts. Please verify."

### Missing Artifact Recovery

If a stage references prior artifacts that do not exist:

1. Check which expected artifacts are missing.
2. Cross-reference with state (is the producing stage marked complete?).
3. If marked complete but artifacts missing, offer: re-run the stage or provide artifacts manually.
4. If not marked complete, run the stage normally.

### Contradictory Inputs Recovery

If user inputs from different stages contradict each other:

1. Flag the specific contradiction with quotes from both sources.
2. Do NOT resolve by choosing one interpretation.
3. Ask the user which input takes priority.
4. Update the overridden artifact and log the resolution.

### Error Severity Levels

| Severity | Action | Examples |
|---|---|---|
| **Critical** | Stop and ask user immediately | Corrupted state, missing critical artifacts, unrecoverable parse errors |
| **High** | Stop and ask user immediately | Contradictory inputs, incomplete answers, missing dependencies |
| **Medium** | Attempt resolution; ask user if unresolved | Vague responses, partial context, ambiguous requirements |
| **Low** | Handle silently and log | Formatting inconsistencies, minor naming mismatches |

---

## Appendix A: Stage Graph Reference

Complete reference of all 34 stages with execution metadata. The welcome message is rendered at session start via `companyAnnouncements` in `settings.json` — not a stage.

| # | Stage | Phase | Execution | Lead Agent | Support Agents | Mode |
|---|---|---|---|---|---|---|
| 0.1 | Workspace Scaffold | Initialization | ALWAYS | (orchestrator) | -- | inline |
| 0.2 | Workspace Detection | Initialization | ALWAYS | (orchestrator) | -- | inline |
| 0.3 | State Initialization | Initialization | ALWAYS | (orchestrator) | -- | inline |
| 1.1 | Intent Capture & Framing | Ideation | ALWAYS | aidlc-product-agent | aidlc-architect-agent | inline |
| 1.2 | Market Research | Ideation | CONDITIONAL | aidlc-product-agent | -- | inline |
| 1.3 | Feasibility & Constraints | Ideation | CONDITIONAL | aidlc-architect-agent | aidlc-aws-platform-agent, aidlc-compliance-agent | inline |
| 1.4 | Scope Definition | Ideation | ALWAYS | aidlc-product-agent | aidlc-delivery-agent | inline |
| 1.5 | Team Formation | Ideation | CONDITIONAL | aidlc-delivery-agent | -- | inline |
| 1.6 | Rough Mockups | Ideation | CONDITIONAL | aidlc-design-agent | aidlc-product-agent | inline |
| 1.7 | Approval & Handoff | Ideation | ALWAYS | aidlc-delivery-agent | aidlc-product-agent | inline |
| 2.1 | Reverse Engineering | Inception | CONDITIONAL | aidlc-developer-agent | aidlc-architect-agent | pipeline (aidlc-developer-agent → aidlc-architect-agent) |
| 2.2 | Practices Discovery | Inception | CONDITIONAL | aidlc-pipeline-deploy-agent | aidlc-quality-agent, aidlc-developer-agent, aidlc-devsecops-agent | subagent |
| 2.3 | Requirements Analysis | Inception | ALWAYS | aidlc-product-agent | -- | inline |
| 2.4 | User Stories | Inception | CONDITIONAL | aidlc-product-agent | aidlc-design-agent, aidlc-developer-agent, aidlc-quality-agent | mob |
| 2.5 | Refined Mockups | Inception | CONDITIONAL | aidlc-design-agent | aidlc-product-agent | inline |
| 2.6 | Domain Design | Inception | CONDITIONAL | aidlc-architect-agent | aidlc-aws-platform-agent, aidlc-design-agent | inline |
| 2.7 | Units Generation | Inception | ALWAYS | aidlc-architect-agent | aidlc-delivery-agent | inline |
| 2.8 | Contract Design | Inception | CONDITIONAL | aidlc-architect-agent | aidlc-aws-platform-agent | inline |
| 2.9 | Delivery Planning | Inception | ALWAYS | aidlc-delivery-agent | aidlc-architect-agent | inline |
| 3.1 | Functional Design | Construction | CONDITIONAL | aidlc-architect-agent | aidlc-developer-agent | inline |
| 3.2 | NFR Requirements | Construction | CONDITIONAL | aidlc-architect-agent | aidlc-devsecops-agent, aidlc-compliance-agent, aidlc-quality-agent | inline |
| 3.3 | NFR Design | Construction | CONDITIONAL | aidlc-architect-agent | aidlc-aws-platform-agent | inline |
| 3.4 | Infrastructure Design | Construction | CONDITIONAL | aidlc-aws-platform-agent | aidlc-devsecops-agent, aidlc-compliance-agent | inline |
| 3.5 | Code Generation | Construction | ALWAYS | aidlc-developer-agent | -- | subagent (aidlc-developer-agent) |
| 3.6 | Code Review | Construction | ALWAYS | aidlc-code-reviewer-agent | -- | inline |
| 3.7 | Build and Test | Construction | ALWAYS | aidlc-quality-agent | aidlc-devsecops-agent | inline |
| 3.8 | CI Pipeline | Construction | CONDITIONAL | aidlc-pipeline-deploy-agent | -- | inline |
| 4.1 | Deployment Pipeline | Operation | CONDITIONAL | aidlc-pipeline-deploy-agent | -- | inline |
| 4.2 | Environment Provisioning | Operation | CONDITIONAL | aidlc-aws-platform-agent | aidlc-devsecops-agent, aidlc-compliance-agent | inline |
| 4.3 | Deployment Execution | Operation | CONDITIONAL | aidlc-pipeline-deploy-agent | aidlc-developer-agent | inline |
| 4.4 | Observability Setup | Operation | CONDITIONAL | aidlc-operations-agent | -- | inline |
| 4.5 | Incident Response | Operation | CONDITIONAL | aidlc-operations-agent | -- | inline |
| 4.6 | Performance Validation | Operation | CONDITIONAL | aidlc-quality-agent | -- | inline |
| 4.7 | Feedback & Optimization | Operation | CONDITIONAL | aidlc-operations-agent | aidlc-aws-platform-agent | inline |

**Execution key:**
- ALWAYS: Executes for all scopes that include this stage.
- CONDITIONAL: May be skipped based on scope, project type, or execution plan.

**Mode key:**
- `inline`: Runs in the orchestrator conversation. User can interact.
- `subagent (<agent-name>)`: On Claude Code, delegated via the Task tool with `subagent_type` set to the named agent (e.g., `aidlc-developer-agent`). The subagent inherits the full session toolset unless narrowed by an optional `tools:` allowlist; `disallowedTools: Task` blocks nested delegation. Other harnesses use their native dispatch and tool-policy surfaces; Kiro delegate allowlists omit `subagent`.

---

## Appendix B: Hook Reference

The framework hooks are registered project-wide in `settings.json` (they self-gate their workflow actions when no workflow is active). Three of them are detailed below. The rest, including `aidlc-run-sensors.ts`, `aidlc-sync-workflow-state.ts`, and `aidlc-rebuild-stage-graph.ts`, are covered in [Hooks and Tools](06-hooks-and-tools.md), which carries the authoritative hook list and full source-level documentation for all of them.

### PostToolUse: aidlc-write-audit-log.ts

- **Matcher**: `Write|Edit`
- **Trigger**: Every Write or Edit Claude Code tool call during the skill session.
- **Behavior**: Filters to the intent's record-dir paths and the active space's CodeKB. Skips the `audit/` shards themselves (avoids recursion). Emits a canonical `ARTIFACT_CREATED` (Write to net-new path) or `ARTIFACT_UPDATED` (Edit, or Write overwriting existing) event via `appendAuditEntry`. Uses `mkdir`-based locking via `aidlc-lib.ts`.
- **Exits silently** if the active intent's `audit/` shard does not exist.

### PreCompact: aidlc-validate-state.ts

- **Matcher**: (empty -- matches all compaction events)
- **Trigger**: Before Claude Code performs context compaction.
- **Behavior**: Exits silently if no state file exists. Validates `aidlc-state.md` contains "Stage Progress" and "Current Status" sections. Appends `SESSION_COMPACTED` to the audit trail when the trail exists.

### SubagentStop: aidlc-log-subagent.ts

- **Matcher**: (empty -- matches all subagent completions)
- **Trigger**: When any subagent finishes execution.
- **Behavior**: Exits silently unless the active workflow is live (`Status: Running`, or a stage run on its own open on it after it finished or with no work). Otherwise emits a canonical `SUBAGENT_COMPLETED` audit event via `appendAuditEntry` (replacing the earlier free-form `## Subagent Completed` markdown write). Fields: agent type, agent ID, and truncated message (first 200 characters). Uses `mkdir`-based locking via `aidlc-lib.ts`. A forwarded `SubagentStart` (Cursor, Kiro IDE) records `SUBAGENT_DISPATCHED` instead, as the deliver-stage-rules hook does for every dispatch it lets go elsewhere.

These hooks are TypeScript sources routed through `aidlc`; they require neither
Bun nor `jq` at runtime.

---

### Human turns and protected question responses

The human-turn hook keeps that a person replied to the open question, and their
exact words; it never reads meaning into them. The conductor reads the reply and
records the choice the person made through the question's own command; the
engine requires a reply since the question was shown and carries the person's
words on the receipt (`Person Reply`). While the engine's Plan Approval
question is the active directive, `notePlanApprovalAskReply` keeps each message
on the open question from any chat on this piece of work (a typed one in a chat
where the agent has asked a question of its own with `log decision` since the
plan question was last shown in that chat, still open, goes to that question
instead; another chat showing the plan question does not count) with the
fingerprint of each plan as it stood then, and the
conductor's `answer --checkpoint plan-approval` (`recordPlanApprovalAnswer`) takes the
fingerprint of the plan files as they are and, for an approval of that plan,
writes the questions-file answer, the
receipt, and the `PLAN_APPROVAL_RECORDED` row. A request to look at the plan
again is the conductor's `answer --details "Review the plan"`
(`requestPlanApprovalReviewNow`). Otherwise the reply goes to the
legacy Kiro IDE path's `recordPlanApprovalHumanResponse`, or to
`recordProtectedHumanResponse` for the session's verification-command,
Construction-policy, or checkpoint-approval question. Minting either challenge
removes the other challenge and response; if conflicting files nevertheless
exist, the hook deletes both and records no
response. A protected response binds the session, the fresh challenge ID, and the
person's words, and a reply that is exactly one offered choice also records it
as their pick. Its consumer also requires the current canonical target digest.

When a picker supplies the rendered question, a single pick answers the
protected question when its exact text digest matches the minting command's
`--decision` text, or, however the conductor worded it, when the picker offers
only Approve and Request Changes (`(Recommended)` stripped) and the person
picked one of them. Several picks never answer it, even under the exact text;
a picker offering any other option, or a pick outside those two, answers some
other question. Without rendered text, the one-open-question rule is the
fallback. Every `log decision`, including an
ordinary question, withdraws protected consent for its explicit or
ancestry-resolved session before recording the decision; if the session cannot
be resolved, it withdraws every session's protected consent. Opening a lifecycle
gate through `report --result awaiting-approval` also withdraws every session's
protected consent. Ask protected questions one at a time and wait for the answer
before anything else; a withdrawn question must be asked again. These ordinary
decision and lifecycle-gate withdrawals do not change Plan Approval's separate
challenge/response lifecycle.

## Appendix C: Approval Gate Patterns

### Standard 2-Option Gate (Construction and Operation)

```
AskUserQuestion({
  questions: [{
    question: "[Stage Name] complete. How would you like to proceed?",
    header: "Approval",
    multiSelect: false,
    options: [
      { label: "Approve", description: "Continue to [next stage]" },
      { label: "Request Changes", description: "Provide revision feedback" }
    ]
  }]
})
```

`[next stage]` is rendered verbatim from the `next_stage` field (the display
name of the next in-scope stage) on the reply that opened the gate (`report
--result awaiting-approval` or `revised`, computed when the gate opens, so a
plan change made during the stage is in it), else the run-stage directive's
(computed at emit time), or `Complete workflow` when `next_stage` is null. In
the checkout that claimed a team Unit, a Unit step's `next_stage` is that
Unit's next step, and after its last one `landing Unit <unit>`: Build and Test
runs once every Unit lands. The
conductor never infers the next stage. The same reply's `narration` says what
the stage produced and where ("<Stage> is ready for your review. It produced
requirements.md and requirements-analysis-questions.md (5 questions, all
answered), in <folder>/."), from the files on disk, so the person sees it even
when no summary comes before the question; the gate shown again by a later
`next` carries the same line. Beside a questions file it gives the number of
questions, and how many are still blank ("8 questions, 2 still blank") or that
all are answered ("8 questions, all answered"). When the record shows that the
agent answered them and nobody was asked (`nobodyWasAsked` in
`core/tools/aidlc-questions.ts`), the line says that instead ("2 questions,
which I answered without asking you"), until the person's next message. When any
part of that is not on record, a filled `[Answer]:` line does not tell who
filled it, and "all answered" means that every answer is filled in. On Claude Code the approval box itself also shows
it under the agent's question (06-hooks-and-tools.md, "A stage gate's box shows
what the stage produced"), so it does not rest on the agent saying it first. Words typed at an open gate that ask what the
stage found are answered from those files first, then the approval question is
asked again (the `next <words>` step says so before its new-work branch).

The reply that opens or shows the gate, the gate-only step, every engine `ask`,
and the JSON `log decision` and the checkpoint asks print, carry `question_id`:
the id of that question on the record (its `Question Id` on the asking row,
`tools/aidlc-questions.ts`). It is structure for the agent, never shown to the
person; nothing reads it back yet.

### Conditional Approve-and-Add Gate (Ideation and Inception only)

```
AskUserQuestion({
  questions: [{
    question: "[Stage Name] complete. How to proceed?",
    header: "Approval",
    multiSelect: false,
    options: [
      { label: "Approve", description: "Continue to [next stage]" },
      { label: "Request Changes", description: "Provide revision feedback" },
      { label: "Approve, and add [Skipped Stage] next", description: "Include [stage], which was skipped, and start it now" }
    ]
  }]
})
```

The pick runs `next --add <stage>`, whose step names the `recompose --add` and then the report that records the approval, so the added stage runs next. When the agent records the approval first, the approval has already moved the work past the skipped stage and started the next one; while nothing of that stage is in the work's record yet (and nothing else after the skipped stage has started), `recompose` still takes the add, the step carries on, and `next` makes the backward jump itself (`aidlc-jump execute --target <stage> --direction backward`, at Code Generation too) and returns the added stage's step; the jump resets only the stage the work had just entered and says nothing, so the added stage runs next either way and the state is the one the add-first order leaves. Once anything after it has started, an add behind the current stage is refused with the isolated run, as any is.

### No git: said once, at the first gate

In a project with no git (neither the folder, a repo of the work nor a git
checkout in the workspace is inside a git work tree, `isGitRepo` in
`aidlc-git.ts`), the first gate the project shows carries "This project has no
git, so AI-DLC can't undo the changes it makes to your files; to get an undo,
run `git init` and commit them." in its `change_notices`: the reply that opens a stage gate or a team
Unit's gate, or `next` showing an open gate again. Every shipped scope shows a
gate before Code Generation. Once that step is written the engine records it in
`aidlc/.aidlc-engine/sessions/no-git-said` and no later gate in the project says it;
an unattended run (`AIDLC_UNATTENDED=1`) says it without the record, so the
person who takes over hears it at the gate shown again.

### Revision Loop Escape Hatch

The reply that shows the gate (`report --result awaiting-approval` or
`revised`) carries the stage's own change-request count, `revision_cycle`,
read from the audit trail so it survives a park. When it also carries
`accept_as_is: "offered"` (from the third request on), a third option appears:

```
AskUserQuestion({
  questions: [{
    question: "[Stage Name] -- this is revision cycle [N]. How would you like to proceed?",
    options: [
      { label: "Approve" },
      { label: "Request Changes" },
      { label: "Accept as-is", description: "Approve it as it is and move on" }
    ]
  }]
})
```

The "Accept as-is" option is reported as the gate's approval and completes the stage.

When the reply carries `accept_as_is: "next-revision"` (at the second request, before the escape hatch activates), the approval question includes a note: "After one more revision, an 'Accept as-is' option will become available." The conductor takes both from the reply and never counts the rounds in the chat.

### Final Stage Gate (4.7 Feedback & Optimization)

```
Options:
  - Approve (workflow complete)
  - Request Changes
```

### Build-and-Test Failure Loop-Back

The Build-and-Test failure loop-back in the loop-back protocol module
(`aidlc-common/protocols/stage-protocol-loopback.md`) ends with its
impact-estimated halt-and-ask question. The loop-back reopens Code Generation for the Unit(s) the diagnosis names
(`next --stage code-generation --unit <unit>`, which prints the `jump reopen`
that moves the work back); every other Unit keeps its finished work, reviews
and approvals. Only a cause that spans every Unit reopens it for all of them,
through the backward jump. The replay is settlement-aware. Artifact-only Code Generation
workflows (Construction checkpoints off, no lifecycle receipt yet) may return directly to the all-covered gate; sticky receipt-mode
workflows re-emit per-Unit directives and re-mint `unit start` / `unit
complete`. Both routes apply the planned fix and deterministic Artifact Re-use
decisions before the gate, then invoke the declared reviewer for every
reopened Unit to record fresh current-attempt `REVIEW_COMPLETED` receipts:
the reopen invalidates those Units' prior reviews and approval refuses without
replacements. Unit-major uses this serial per-Unit route and never invokes the
autonomous swarm. While Plan Approval is on, each reopened Unit's repaired plan
comes back for it before generation: a gated "Retry with fix" authorizes the loop-back,
not plan content the person has not seen.

---

## Cross-References

- [Architecture](01-architecture.md) -- 5-layer model, execution model
- [Stage Protocol](04-stage-protocol.md) -- behavioral contract for all stages
- [Agent System](05-agent-system.md) -- agent frontmatter, tool restrictions
- [Hooks and Tools](06-hooks-and-tools.md) -- hook system, audit event taxonomy
- [Knowledge System](10-knowledge-system.md) -- 6-step knowledge loading order
- [Diagrams](diagrams.md) -- all Mermaid diagrams consolidated

## Completed-stage validity advisory

Immediately before normal happy-path routing, `next` performs a read-only
validity inspection. Runtime artifact instances are resolved through the active
Bolt DAG, `produces_kinds`, and the shared canonical filename resolver, then
compared through compact stage-level structure/content fingerprints.

Direct mismatches project `stale`. Propagation follows artifact dependencies
observed in completed consumer receipts, so absent optional inputs do not cause
false invalidation. If any completed result is stale or needs revalidation, the
engine keeps the normal directive kind and attaches a machine-readable
`stage_validity` advisory. Its `warning` is the person's line in plain words
(which finished stage is behind and what to say to redo it, or that a check
could not run); the conductor says it the first time it appears in a
conversation, then continues routing. The step that tells the conductor to say
it counts that warning as heard in the chat, so the later steps there leave the
advisory off; another chat on the work hears it once, and `/aidlc --status`
keeps naming the stage until it is redone. A rules part carries the advisory
without that instruction, a read-only probe is shown to nobody, and a step Kiro
CLI's prompt hook runs ahead of the agent may never reach the chat, so none of
them counts. An inspection that fails outright still says it could not check on
each step.
When the only change is an edit to the stage's own documents, still there, the
line names them, says the work carries on with them, and asks whether to redo
the stage: "requirements.md changed after Requirements Analysis finished. I'm
carrying on with it as it is. Do you want me to redo Requirements Analysis with
your change instead?" The conductor says it as written, never guesses who made
the change, and reads the person's answer in their own words: a yes is their
redo request; anything else carries on.
Under Guard Policy `relaxed` or `off` an edit to a document that is still there
is not raised on `next`: the guard accepts it and says it once. A document that
is gone and a project-type change still are, and `/aidlc --status` still lists
every stage behind.
When only the stage itself changed (an AI-DLC update, a plugin turned on, or the
team's own stage edit changed what it reads, writes or when it runs) and nothing
of the person's work did, the stage is not behind and no later stage is
affected, under every Guard Policy. When the stage now needs an input it did not
need when it ran (a new required input, or one made required), the next step the
person hears carries one `change_notices` line that asks nothing: "AI-DLC now
does Functional Design differently from when yours ran; your work stands, and
`/aidlc --stage functional-design` goes back to it (the stages after it reopen
too)." Any other change to the stage itself (an optional input or output added
or removed, an input made optional, a changed condition) is not said. Either
way, once a step is said, a `STAGE_DEFINITION_CHANGED` audit row records the
stage's receipt for its new definition, so no later step or conversation says it
again, `/aidlc --status` names the stage with that line, and a later change to
what the stage now reads is raised as usual. A change to the person's work in
the same window keeps the question above.
A change to a finished stage's own documents made before the person's next
message after the one that approved it ("yes, but add FR-2", then the edit)
is approved with it, under every Guard Policy: the approval names that message
(`Message Id`), the person has sent nothing since in any conversation on the
work, and no decision since names another message or none (the run's own
approval closes it). Nothing is said, and once a step is said a
`STAGE_OUTPUT_AMENDED` row records the stage's receipt for the files as they
are, so a later edit is raised as usual and `/aidlc --status` says nothing
about it. An edit after the person's next message, or with an approval that
names no message, keeps the question above.
Inspection-unavailable stages remain a per-turn advisory because they need
attention. Receipt-less histories are not shown by `next` or by
`/aidlc --status`, so migration adds no warning.

The suggested recovery uses the existing explicit jump path:

```text
/aidlc --stage <earliest-affected-stage>
```

A successful re-completion writes a fresh receipt. Existing workflows and prior
Draft receipt formats remain fail-open until their stages complete again. Full
inspection runs on `next` and explicit `--status`, never on each statusline
render.
