# Hooks and Tools

This chapter documents the hook system architecture, all seventeen hook scripts, the audit event taxonomy, CLI tool configuration, and the deterministic utility tool.

> **Path convention.** State, audit, and artifacts live under the active intent's **record dir** — `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/`, written `<record>/` below (a compact UTC date prefix plus a short kebab-case label so record dirs sort chronologically; the canonical id is the UUIDv7 in the `intents.json` registry row). The audit trail is a directory of per-clone shards under `<record>/audit/`, not a single file.

---

## Hook System Architecture

This implementation uses seventeen TypeScript hook sources in `.claude/hooks/`. A source-generated `dist/` projection invokes them through `bun`; native installs and versioned release runtimes route them through `aidlc engine hook`, `aidlc engine statusline`, or an `aidlc engine adapter` target. All seventeen are **project-wide**: the statusline via the top-level `statusLine` key, which reaches each person's own `.claude/settings.local.json` when they choose AI-DLC's status line, and the other sixteen via the `hooks` block of `settings.json`; they fire regardless of which skill is active when the host permits project hooks. Claude Code managed `allowManagedHooksOnly: true` overrides the project registration and blocks those hooks; `/aidlc --doctor` detects that policy. They were previously split (six declared in `aidlc/SKILL.md` frontmatter as skill-scoped, the rest project-wide); v0.6.0 moved the skill-scoped six into `settings.json` so every entry point (the orchestrator, each packaged scope/stage runner, and any hand-written customer runner) inherits the deterministic spine with no per-runner `hooks:` block.

Eleven of the seventeen are **non-blocking**. Six are **flow-altering**: the `Stop` hook keeps the forwarding loop running, the deliver-stage-rules hook attaches exact active-stage rules to subagent briefs where the harness supports input rewriting, the plan-approval guard refuses premature code-generation dispatches, the reviewer-scope hook refuses sibling-unit reviewer access, the review-freeze hook refuses a reviewed-output write that would void a fresh terminal review receipt before the gate, and the state-transition guard refuses tool calls into AIDLC's hooks and runtime records and a helper agent's lifecycle commands (a direct lifecycle call that bypasses `aidlc-orchestrate.ts report` is refused by the state tool itself).

```
.claude/hooks/
+-- record-human-turn.ts     # UserPromptSubmit + PostToolUse AskUserQuestion (project-wide, settings.json, TypeScript)
+-- deliver-stage-rules.ts    # PreToolUse + PostToolUse Task|Agent, SubagentStart (project-wide, settings.json, TypeScript, flow-altering)
+-- plan-approval-guard.ts # PreToolUse generation dispatch/write/shell tools (project-wide, settings.json, TypeScript, flow-altering)
+-- state-transition-guard.ts # PreToolUse shell/file-write tools (project-wide, settings.json, TypeScript, flow-altering)
+-- reviewer-scope.ts    # PreToolUse file/search/shell tools (project-wide, settings.json, TypeScript, flow-altering)
+-- review-freeze.ts     # PreToolUse file-write tools (project-wide, settings.json, TypeScript, flow-altering)
+-- write-audit-log.ts      # PostToolUse Write|Edit (project-wide, settings.json, TypeScript)
+-- run-sensors.ts       # PostToolUse Write|Edit (project-wide, settings.json, TypeScript)
+-- sync-workflow-state.ts   # PostToolUse TaskUpdate (project-wide, settings.json, TypeScript)
+-- rebuild-stage-graph.ts   # PostToolUse Bash (project-wide, settings.json, TypeScript)
+-- fold-usage.ts        # PreToolUse + PostToolUse (project-wide, settings.json, TypeScript, Claude-only producer)
+-- validate-state.ts    # PreCompact (project-wide, settings.json, TypeScript)
+-- log-subagent.ts      # SubagentStop (project-wide, settings.json, TypeScript)
+-- aidlc-continue-workflow.ts        # Stop (project-wide, settings.json, TypeScript, flow-altering)
+-- session-start.ts     # SessionStart (project-wide, settings.json, TypeScript)
+-- session-end.ts       # SessionEnd (project-wide, settings.json, TypeScript)
+-- aidlc-statusline.ts  # statusLine (each person's settings.local.json, on their yes, TypeScript)
```

### Hook Summary

| Hook | Event | Scoping | Matcher | Purpose |
|------|-------|---------|---------|---------|
| `record-human-turn.ts` | UserPromptSubmit + PostToolUse | Project-wide (settings.json) | (empty) / `AskUserQuestion` | Record a `HUMAN_TURN` event when a supported prompt-submit or answered-widget seam fires; the approval/interview gate requires one since the last gate resolution, a stage gate one sent since the stage started and after the gate was shown (or the message the agent names with `--message`), and an interview answer any reply of theirs in that chat that no decision has used yet, sent before or after its question was logged (or the message named with `--message`; a choice the person left to the agent is recorded with `--on-instruction --message <id>`, naming the message that left it, and at a later stage one they left for the later stages too stands on their recorded `Use your recommendations` with no message named). A turn that was only a command to AIDLC (an `/aidlc`, `/aidlc-<runner>` or `$aidlc` line with no words after its flags, or with its words behind an unquoted `--`, which describe new work; words after the entry and its flags, such as `/aidlc approve the code plan` or `/aidlc --guard-policy off approve the plan`, are a reply kept without the entry and its flags, and the settings typed with them are the agent's to read and apply through the setter; other text that starts with a slash is a command too) is marked `Reply: command`: a decision on an open question does not count it as a reply, the guard-recovery ask does not take it, and the conductor carries out the command and leaves the question open. A question about a switch ("skip plan approval?") is the agent's to answer, and nothing marks it. Every harness routes the event through `aidlc.ts engine hook record-human-turn`, which launches the authority-bearing module through its private process capability. Executing or importing the hook file directly mints nothing. `AIDLC_UNATTENDED=1` suppresses this authority-bearing mint across the shared hook and every harness adapter; non-authority forwarding markers remain unchanged. A prompt that arrives in a swarm worker's worktree (`.aidlc/worktree-meta.json` carrying `swarmUnit`, the copy swarm prepare made for a worker; a session started there, such as a headless `codex exec`, sends its brief as a UserPromptSubmit) is the conductor's brief, never a person's turn: the hook withholds the same authority there (no `HUMAN_TURN`, no `QUESTION_UNANSWERED`, no kept words, no message record, no switch), says nothing about it, and still writes the heartbeat and the conversational marker; finalize merges that record back into the main record, whose merge refuses every authority row. The declaration is opt-in because only the driver knows whether it is unattended. The event proves ordering/presence only: harnesses do not uniformly expose trusted response text, so it does not authenticate later `--user-input`, `--feedback`, or `--details` prose. The hook applies no setting: a switch typed as a flag is in the message record, and the agent runs the setter `next` names for it (a chat with no work selected keeps it for the piece of work it starts next). An attended typed prompt that arrives while a review request of the active workflow has no verdict, with nothing asked, verified or decided since the request (`next`'s own review receipts confirm it still waits), adds one context line telling the agent to run `next` before retrying the review or recording anything; it is a note, never a block, and a read that fails adds nothing. A typed help request (`/aidlc` or `$aidlc` followed by only `--help`, `help` or `-h`, as the engine's own `classifyTerminalCommand` reads it) adds the help to the turn's context line, in the wording the Kiro adapters use for a command they ran (`terminalCommandRelay`), so on Claude Code and Codex the agent shows it with no command to run; it is left out for a host's turn, when the whole line would pass 9,500 characters (Claude Code keeps 10,000 of a hook field; the agent then runs the help itself), and when a Kiro adapter forwards the turn with `relays_terminal_output` (its own prompt hook runs the command the person typed and hands over the output). A message on the work also hands the agent the lines AI-DLC showed the person itself since they last wrote, which no step gave it (Claude Code's interactive CLI, and the one line shown in Codex's terminal): each whole, in the order they were shown, after the message's id and the line on a review with no verdict, and before the help; the agent is told to act on a line only where the message asks for it (`shownLinesNote`, `changeShownPersonLines`). The oldest are left out where they do not all fit in those 9,500 characters. A message that is only a command, a host's turn and a question box nobody answered leave them for the next message, and a line that stood in the box just answered is not repeated, as Claude Code hands that box back to the agent as it was shown. The hook never reads meaning into a reply: it keeps that the person replied to the open question, and their exact words, and the conductor reads the reply and records the choice the person made. When the active directive is the engine's Plan Approval question, each message is kept on that open question from any chat on this piece of work (`notePlanApprovalAskReply`); so is each message typed while a park the person asked for stands over the question, which is the step their resume opens again (their words only: a pick in a question box then is recorded by the conductor's answer once the work is picked up); when that message is exactly "done", the questions file's own `[Answer]:` line is read too (`notePlanApprovalFileAnswer`), and an answer the person wrote there that is one of the choices is recorded as their pick, exactly as an exact pick typed in chat is, with one line naming the file; anything else they wrote there is named for the conductor to read, and the engine never overwrites an answer they wrote while the same question stands; the conductor's `answer --checkpoint plan-approval` records the choice once a reply that is more than a command to AIDLC is on record after the question was shown (a kept "skip plan approval?" is a question about the switch, not an answer; the refusal names `engine config set guard.plan-approval off` for when they want it off), takes the fingerprint of the plan files as they are, and writes the questions file, the receipt, and the `PLAN_APPROVAL_RECORDED` row with `Person Reply`. A protected question (verification command, Construction policy, checkpoint approval) keeps the reply the same way for its consumer. Any other engine question (where the work belongs, the new-work offers, which record or plan) publishes its own open-question marker, so by default the reply while it is open is its answer alone: the turn's row names it (`Open Question: <ask type>`), and no question beneath takes it (a protected question, a guard-recovery ask, a stage gate: their presence checks and the words on their records leave it out), which `next` asks again once it is answered. A question whose own command records its answer (a Unit sign-off, an answer to a builder's proposed change: their `QUESTION_ANSWERED` names its `Question Type`, which closes it by the question ledger's own rule, `engineAskAnsweredSince`) is no longer open once that row is written, so the person's next message is their own. When it did answer one of them, the conductor names it with `--message <id>` (on `report`, `bolt checkpoint`, `bolt swarm-checkpoint` and `log answer`), and the refusal that left it out names its id and time. The conductor records a request to look at the plan again with `answer --checkpoint plan-approval --details "Review the plan"`: it is recorded for the plan(s) the active directive names, or, while the work is paused or a question that names no plan is open, for the plan(s) the next `next` routes, each keeping the request until its own answer, and a request for several plans is recorded for all of them or for none. When the active directive is a guard-recovery ask for the current state, a reply that is exactly one remedy is the person's pick (`picked_by: person`); when Request Changes is the only remedy, a reply that is not the bare pick is its feedback; any other reply is kept with `selected_op: null`, and the conductor records the remedy they picked with `answer --checkpoint guard-recovery`, where a Request Changes pick waits for, or takes from that same reply, the person's words. The selection and feedback are hashed whitespace-normalized, as the record that the person replied; a repeated `next` retains them only while the state and ordered remedy operation/interaction contract still match. Once that record is ready, `reject` takes the person's words from their messages (or from the one message the conductor names with `--message`) as the `Feedback`, and keeps the conductor's `--feedback` or `--reason`, when it says something else, as `Conductor Summary`; no match between the two is required. Every attended typed prompt with a session ID, and the one answer a single-choice question box carried back (a pick or the text typed into it, which the host does not tell apart), is also kept for that chat in the gitignored `<record>/.aidlc-engine/gate-words/<session>.json`, tagged with the audit shard's size when it arrived; AIDLC commands are left out, and a reply typed after `/aidlc` or `$aidlc` (and after any flags) is kept without the entry. At most 8 messages of 8000 characters are kept, and the file is removed whenever a stage gate is presented or answered and when the workflow completes. Only this hook and the engine write it: the runtime-integrity check refuses a tool call that writes or removes it. A stage-gate decision in the same chat records the messages kept after the stage's latest `STAGE_AWAITING_APPROVAL`, and after any other question answered since: on `GATE_APPROVED` as `Person Reply`, and on `reject` as the `Feedback`, keeping the conductor's differing text as `Conductor Summary`. A reply the hook consumed as a guard-recovery answer is not kept, and any miss records the conductor's text as before. As with `HUMAN_TURN`, the kept words are the prompt text the harness delivered for that chat; they do not authenticate who typed it. Keeping the words is fail-open and never blocks the turn. The hook also writes one message record per attended prompt or answered question box to `aidlc/.aidlc-engine/sessions/messages/<id>.json` (the text as delivered; the typed settings as the engine's own parser reads a `/aidlc` line, and the words after them; what a question box carried back, one entry per question asked and `null` where the person left one blank; every stored string is cut, 8000 characters for the text and the words, 2000 for a box's question or reply, and `cut` says so; a typed prompt the record cuts is also kept whole beside it, as the host delivered it, in `aidlc/.aidlc-engine/sessions/messages/<id>.txt`, up to 128 KiB (`REQUEST_MAX_BYTES`, the same number a request file may carry) and removed with its record; when it keeps that copy for an `/aidlc` line of words alone, by the engine's own parse (no flag, verb or flag-shaped token `next` does not take), in a chat whose work has no record yet, it adds one line for the agent (`firstStepNote`): AI-DLC has the message on record, so the agent runs `next` with nothing after it and `next` reads the line from the copy, instead of the agent typing it all again; Claude Code and Codex get it in the context line, the opencode adapter asks for it (`wants_first_step_note` on the payload) and gets it in the line's own `firstStepNote` key, which it appends to the `/aidlc` command's text for the model, a Kiro adapter's turn (`relays_terminal_output`) gets no line of it in the context, and Copilot and Cursor take no context from this hook) and names it in the row's `Message Id:` field. A prompt the host left empty is recorded as a prompt whose words are unknown. On Copilot, a skill the person invoked by its slash name arrives as the host's own wrapper (its sentence, then the installed SKILL.md body with every `$ARGUMENTS` replaced by the typed words), so the Copilot adapter records the line rebuilt from it, `/aidlc <args>`: it locates the installed skill file inside the prompt by the file's own text before the first and after the last `$ARGUMENTS`, derives the arguments from the lengths, and accepts the rebuild only when the body with those arguments equals the prompt's region byte for byte (once more with CRLF folded to LF on both sides); the host's sentence proves nothing, anything else is recorded as delivered, and the text is a rebuild, not the person's keystrokes. `log decision --message` and `log answer --message` read the record to prove a late-logged question's reply (the id exists, came through this chat or was sent on this work in another, carries the person's words, and is not spent by a later decision); `next` reads this chat's latest record in two cases: when the agent's own command carries nothing of the person's (a bare `next`, `next --resume`, or `--scope` with no words and no `--request`) and that record is an `/aidlc` line with words (or a shortcut's line, `/aidlc-<scope>`, `/aidlc-compose` or `/aidlc-init`, read as the `/aidlc` line it stands for; a shortcut's line with no words of theirs is left to its own command), on a workspace with no work yet or, with work open, as the agent's first step after it (their turn is still the record's latest row, past the session rows the host writes as a chat starts, resumes, compacts or ends), `next` reads the line exactly as if the agent had passed it, whole from the copy beside a record that cut it (the plan question for words alone, creation for a plan the person named, the reply reading while a plan question is open, the reading of their words over open work), and a scope the agent named on its own gives way to it; an `/aidlc` line with nothing after the entry word, over open work and in the same first step, picks the work back up as `next --resume` does, whichever the agent sent; and when the agent's command does carry their request as words, under the same rules for which line is theirs, the request is recorded and quoted back in that line's own words, as typed with their quote marks, rather than the agent's retyped copy (one without their accents, say): all of them on a line that routes on the plan the agent's call routes on, and on a line whose first word is also a plan's name, all of them when the agent routes on no plan or the rest after that word when it routes on that plan (a line with a flag `next` does not take keeps the agent's words), while the agent's command still routes as passed, except that a command carrying nothing but those words and the plan the line names (or none when it names none), for a line that also types a setting and nothing else, or with no work selected also `--skip`/`--add` or `--project-type`, is read as a bare `next` reads that line when that reading takes it (otherwise the command routes as passed), so a setting typed among the words (`/aidlc express: add a --review advisory option`), and with no work selected a `--skip` too, applies as it does on that line alone; nothing else reads it, no line names it to the person, and an unattended driver writes none. A prompt the HOST made for the agent is not the person's turn: the payload's `origin` (set by the Kiro CLI and Kiro IDE adapters from Kiro's own chat record `~/.kiro/sessions/<workspace>/<session>/messages.jsonl`, where a typed message carries `_meta.kiro.userMessageTag` and a message Kiro made carries `_meta.kiro.syntheticUserMessageReason`, or, where Kiro leaves no mark, from one of its fixed sentences, anchored: the `<original_user_request>` workflow brief, the `[SYSTEM] Sub-agent synthesis:` opening; the record's rows are `{id, timestamp, payload}`, and a workflow's finish notice, however it ended, is marked there), or, for Claude Code, the transcript row for the payload's `prompt_id` whose `turnOrigin` is `task_notification` or `scheduled`, `promptSource` is `system` or `origin.kind` is `task-notification` (a typed turn says `human`/`typed`, an SDK turn `sdk`; a slash command's row holds Claude Code's envelope of it, read as its command name and arguments), with the whole `<task-notification>...</task-notification>` element as the fallback when the transcript has no row; Claude Code writes that row only after the hook returns, so a turn with no row yet is recorded as the person's with Claude Code's key for it (`aidlc/.aidlc-engine/sessions/claude-turns/<session>.json`), and the next engine command or hook (`settleClaudeTurnsFirst`: the human-turn hook, the dispatcher's other hooks, and the entry of every engine tool that reads a person's turns; not a tool its parent runs under the parent's workspace lock, `AIDLC_WORKSPACE_LOCK_OWNER_PID`, such as plugin compose's table generators, since the settle takes that lock) reads the row: a turn Claude Code started itself (a scheduled wake-up) gets a `HOST_TURN` naming its `Message Id` on the work's record, which every reader of the person's turns honours, and its message record and the replies kept for it are withdrawn (before any work exists, or in a chat outside it, the message record alone, so the plan question for new work does not read it as a reply); a turn whose row is not written yet stays the person's until a later read finds it, or, for Copilot, set by its adapter when the prompt is the reason its Stop case last sent to that chat (the CLI hands a Stop block back as a new prompt; the adapter keeps only its digest, in `aidlc/.aidlc-engine/sessions/<session>.copilot-stop-note`, and the chat's next prompt spends it, matched or not, unless it is the notice below), or when the prompt is one GitHub Copilot CLI `<system_notification>` element and nothing else (its notice that a shell command it handed back still running has completed). A host's turn records one advisory `HOST_TURN` row (`Origin: host`, `Reason`, `Source: record|template`, never the text) and nothing else: no `HUMAN_TURN`, no message record, no kept words, no reply note, no conversational marker. Anything unknown is the person's turn (a message sent while a turn runs has no transcript row and rides the running turn's `prompt_id`; it counts; a payload `session_id` other than the chat's `KIRO_SESSION_ID` decides nothing by itself, since that variable named the chat even for a workflow step's prompt and may not name the tab a message came from), and every `HUMAN_TURN` now carries `Origin: person` and `Source: typed` or `Source: picker`. On the work (a chat that has joined it, the work not finished, or finished in a chat that took part in it, where the message is that chat's turn; never under `AIDLC_UNATTENDED=1`), a typed message that is not only a command, and an answer in a question box (Claude Code's `AskUserQuestion`, Codex's `request_user_input`), adds one line to the hook's context for the agent, and so does a reply while this chat's plan question for new work is open, outside the work or before any exists (so a setting asked beside the plan pick names it too; no other prompt there gets a line), under the event the host fired (`PostToolUse` for a box answer: a host drops context named for another event), naming the message it kept, so a reply, a setting asked in a box answer and a check the person asks in chat to change with nothing waiting on them name it with `--message` on the first call (`This message of the person's is on record as <id>: ...`) and never its words; Claude Code, Codex and both Kiro adapters (the `kiro` tree's on Kiro CLI's v2 engine, and the `kiro-ide` tree's, which Kiro CLI on its v3 engine shares with Kiro IDE) hand that line to the agent (Kiro CLI on its v3 engine shows the person none of a hook's output; Kiro IDE shows it only inside the card's Command output fold, which the person opens on purpose); the adapters that hand the agent none of the hook's lines (Copilot, opencode, Cursor) leave it out, and there the reply steps `next` prints at an open gate, question or code plan question name the same ids, oldest first with their times |
| `deliver-stage-rules.ts` | PreToolUse + PostToolUse, SubagentStart | Project-wide (settings.json) | `Task\|Agent`; SubagentStart all agents | **Flow-altering.** Resolve the dispatched stage's substantive active-space rules and deliver the text the engine resolves for them (each file without its HTML comment blocks) using the transport declared in `stage-protocol.md` § "For subagent stages" step 2. After an accepted background dispatch, add one session-scoped entry to `aidlc/.aidlc-engine/sessions/subagent-inflight.json` so the Stop hook can wait for its result; rejected dispatches add nothing. On Claude, the PostToolUse registration delivers no rules: it only records a launch whose response is `async_launched` when the input had no `run_in_background: true`, because Claude Code starts agents in the background without that flag. Rewrites Codex, opencode, and Copilot inputs. On Claude the PreToolUse call runs as written (auto mode refuses a call a hook changed after its review) and the SubagentStart registration gives the starting AI-DLC agent the bundle of the stage on record as its context; where that would be over Claude Code's limit for a context it shows whole (10,000 characters; the hook counts UTF-8 bytes, never fewer), the rule files the agent's chat loaded and still holds (the session's load record, `rulesHeldAsLoaded`) are named in one line instead of repeated, and only a context still over the limit opens with a sentence telling the agent to read the whole file Claude Code saved it to. Kiro CLI uses its registered agents' native `resources` preload of the full active-space memory tree: a preload-served incomplete brief proceeds silently (exit 0, empty stderr; opt-in `hookDebug` only). Before dispatch, its adapter requires each selected installed roster worker's project-local `.kiro/agents/<name>.json` (including plugin workers, excluding the composer and non-roster helpers) to parse and include `file://aidlc/.aidlc-engine/active-memory/**/*.md` (the engine's git-ignored copy of the active space's memory; the older `file://aidlc/active-memory/**/*.md` and `file://aidlc/spaces/<active-space>/memory/**/*.md` are still accepted), each worker's own accepted glob resolving to at least one existing Markdown file (the engine writes the copy in whichever of those copy folders any `.kiro/agents/*.json` names); absent, malformed, stale, or unresolved preloads block with exit 2 and repair guidance. In a team's build that follows the lead's rules, each such worker's brief must also name the file of the build's record that holds them (`<record>/.aidlc-engine/lead-rules.md`, which the step's brief note and the reviewer's request hand over on this row); a brief without it blocks with exit 2 and the line to add. After preload validation, the adapter forwards core exit 2 (unloadable required rule: block) and core exit 3 (valid bundle exceeds the hook rewrite channel: advisory, dispatch proceeds with exit 0). Every other harness retains verbatim brief delivery; Kiro IDE also uses always-included workspace steering with live memory-file references. Idempotent when the exact bundle is already present |
| `plan-approval-guard.ts` | PreToolUse | Project-wide (settings.json); on Claude Code and Codex inside the one tool-call guard registration | `Task\|Agent\|Edit\|Write\|Bash` (plus harness-native patch aliases) | **Flow-altering.** Enforce code-generation's plan-before-generation ordering (stage Steps 2-4) deterministically: the person's code is not changed before they approve the plan. The active directive selects one authority: `construction/<unit>/code-generation/` when `unit` is present, otherwise zero-Unit `construction/code-generation/`. With the plan-approval fence on, three things wait for that target's current Testing Contract, fingerprinted plan/instructions, explicit "Approve Plan" answer and the engine's receipt: the developer dispatch, a file-tool or shell write to a path inside the project outside AI-DLC's folders, and a shell command whose writes cannot be seen (a variable or substitution, an interpreter, an unknown program with no visible target). Everything else passes: AI-DLC's own records under `aidlc/spaces` (not the engine's own files there), and AI-DLC's own commands run as installed and unwrapped, which the engine judges itself, a Code Generation completion included (`report` and `state unit complete` wait while its plan does; see [State Machine](12-state-machine.md#stage-machine)). Four conditions stay on AI-DLC's own commands, where no tool of the engine's owns the call: `config flags --bypass` passes once a person has asked; a release fetched or applied through the config tool (`--download`, `--release-base-url`, `--ca-bundle`, `--from` outside `config models`, or a setup run with no section, such as the refresh doctor names) passes once a person has asked (their "update AI-DLC"), never on an unattended run; `--kiro-workflows on`, `--kiro-cli-workflows on`, `--sensor-timeout-ms`, `--plugins` and `config project --reset` pass once a person has asked, never on an unattended run; and a jump (`jump execute` or `jump reopen`) waits for the person's move: the restart they picked at the engine's recovery question, in the exact spelling its resolution returned, or a jump they asked for since the last decision, unless the engine's last step was superseded, or is its Code Generation recovery question and the jump is a restart or Unit reopen it offers, or not the choice the person just picked there (the report that opens the Code Generation gate writes no step, so a jump the person asks for at the open gate passes on the first ask, and so does one to a stage the recovery question did not offer; Copilot's adapter supersedes the step after every print, so there a `jump execute`, or the `jump reopen` it printed, to the stage the agent's own settled `next --stage` claimed on the current state passes too (one Unit's reopen, and after `next --stage <stage> --unit <unit>` only that Unit's; every reached Unit's after `--every-unit`; the person's change, `--via change`, only after `--change`), and so does the jump a print names as its own step, run as printed on the state it was printed on (the re-entry Redo's `jump execute --direction redo`, or a Unit's `jump reopen --via redo`); a reopen with no such claim is told the `next --stage` that prints it). Work that finished at Code Generation keeps Current Stage there, so `next --stage` leaves every jump to this door, and the human-turn hook keeps the person's messages beside that finished record, not on it: a `jump execute` they asked for in this chat since the work finished passes, with no step before or after the finish holding it back, so their redo of Code Generation runs and its plan question is asked as for any redo. So does a Unit's `jump reopen` there: on work built Unit by Unit it puts the work back to Running for that Unit, and that Unit's plan question is asked. The backward `jump execute` that `next` names to a stage the person put back on the plan after the work had just passed over it (the add recorded since the current stage started, with nothing of that stage written yet) passes too: it is their add carried out, and it leaves Code Generation before anything is built. While the person edits the plan files themselves, those files are theirs. While a parallel batch is out (an `invoke-swarm` directive) each Unit's code is written inside the prepared Bolt worktree (`.aidlc/worktrees/bolt-<id8>_<slug>/`) that `prepare` bound to a listed Unit, judged as the worker's own hook judges it (the worker and the reviewer are subagents of the conductor's session, so this hook sees their writes with the parent as its project); any other source write the hook sees in the main checkout waits until the batch lands, and a lowered fence stands aside for it with the usual line and `GUARD_STOOD_ASIDE` row. A file the person asked to change there goes in once `swarm allow-change` recorded their request (`MAIN_CHECKOUT_CHANGE_ALLOWED`; the refusal names that step with their message), and the landing keeps it; a strict Guard Policy the team holds in memory keeps it waiting and says in one line where that is set. One exception, under every Guard Policy: when a listed Unit's landing clashed, or the person's git hook refused its commit, in the checkout it lands in (the main checkout, or in a workspace of several repositories the Unit's own), the files git could not merge in that landing, or combined since, or for a clean merge the hook refused the files it staged, are written there, which is how the landing finishes (`aidlc-worktree.ts merge` names them; a merge the person started is not that landing). While every listed Unit's approved plan holds, a shell command whose writes cannot be seen runs, as in a serial build once its plan is approved, whatever it is spelled as; whether the main checkout changed during the build is the landing's check (`aidlc-worktree.ts` refuses the merge under strict, and keeps the change with one line under relaxed or off). A write to a file the waiting plan does not name runs at once under every Guard Policy. Output discarded to the null device (`/dev/null`, or `NUL` on Windows, or `$null` in a command the harness ran in PowerShell) is not a write, so read-only probes that silence errors stay available. At every stage, not only Code Generation, and in an isolated run with no work, a system package install the agent runs (an OS package manager's install, such as `apt-get install`, `dnf install`, `brew install` or `winget install`, with or without `sudo`; see `hooks/system-install.ts`) waits for the person under every Guard Policy and plan-approval setting: it runs when the person's turn stands with no decision after it (their own request, or their go-ahead after the hold), leaving `SYSTEM_INSTALL_ALLOWED` with that message and their words, or when one plan they approved names the package manager and every package, read as approved (the plan, through the approval's projection, which leaves out a reviewer's appendix, and its test instructions still match the approval fingerprint, so a line added since names nothing; a plan that plan approval off built without asking names nothing); otherwise it is refused with one line whose step is to tell the person the command, and `SYSTEM_INSTALL_BLOCKED`. Delegation uses exactly one `AIDLC-UNIT: <unit>` or `AIDLC-STAGE: code-generation` marker. Each refusal emits `PLAN_APPROVAL_BLOCKED`; missing, conflicting, or unknown markers block instead of guessing from prompt prose. `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1` turns plan approval off on the machine (the engine builds each ready plan without asking and records `PLAN_APPROVAL_SKIPPED`, over a memory Guard Policy strict lock too) and disables this PreToolUse hook, and not silently: while a workflow exists, the first tool call that passes under it appends one `GUARD_DISABLED` audit row (`Guard: plan-approval-guard`, `Tool`), and consecutive disabled calls append nothing until another row lands in the active shard; any failure in that bookkeeping still allows the call. Initial approval evidence and executable artifacts are still required by the owning tools, including `aidlc-swarm.ts prepare`; postapproval content changes use the effective-fence continuation rule below without fabricating approval. A human break-glass receipt (`answer --checkpoint plan-approval --override-file`, recorded only after the person asked for the plan to be built anyway in a reply after the refusal that offers it) satisfies this hook like any other receipt; the hook never proposes it. The developer handoff must also carry the brief's own sections as the brief command prints them (`## Files and commands`, `## The plan file`, the plan heading and the unit-test instructions heading, in either their fence-on or fence-off wording): the two marker lines alone are refused with the same brief command as the step, so a worker is never handed the lines the guard checks without the plan and instructions they head. A refusal that waits on the plan ends with what `next` does: with plan approval on it asks the person; with plan approval off for this work it starts the build without asking anyone, and the refusal says so and tells the agent not to ask the person to approve the plan. |
| `state-transition-guard.ts` | PreToolUse | Project-wide (settings.json); on Claude Code and Codex inside the one tool-call guard registration | `Bash\|Write\|Edit\|MultiEdit\|NotebookEdit` | **Flow-altering.** Protect harness-owned hooks, session controls, runtime records, and the tool-owned audit trail (`<record>/audit/`) unconditionally: a direct write, shell append, copy, move, or removal aimed at a shard is refused with a message naming `engine log decision|answer`, `engine audit append-raw`, and `engine orchestrate report` as the routes, while reads stay open; when the harness supplies delegated-agent identity, also refuse lifecycle/routing commands from reviewers and support agents, recording `STATE_TRANSITION_BLOCKED` with the refused command and the chat; read-only state and ordinary build/validation commands remain available |
| `reviewer-scope.ts` | PreToolUse | Project-wide (settings.json); on Claude Code and Codex inside the one tool-call guard registration | `Read\|Edit\|Write\|Glob\|Grep\|Bash` | **Flow-altering.** Enforce the per-unit reviewer read-scope bound (stage-protocol-reviewer-unit.md) deterministically: while the conductor's reviewer dispatch record (`<record>/.aidlc-engine/reviewer-dispatch.json`) is fresh, the dispatched reviewer's tool calls that reach into sibling units' `construction/` paths - file reads/writes and grep/glob/shell patterns spanning siblings - are refused (exit 2 + a redirecting stderr reason) unless the target is on the record's exempt list. Independently, a checkout carrying a Unit-claim scope stamp may not mutate another Unit's `construction/<unit>/` subtree (a shell `apply_patch` whose every write is its patch's files is judged by those files, not by the patch's text); normalized path resolution closes relative-traversal and case-escape forms before the refusal. `guard.reviewer-scope` and `AIDLC_DISABLE_REVIEWER_SCOPE_HOOK` can lower only the reviewer read-scope check; Guard Policy `off` lowers it and the one-writer check on contribution files. Claimed-checkout write ownership remains mandatory. A helper may not replace a collaborator's contribution file that another dispatch of the same agent wrote, unless it was sent after that dispatch finished, or again after the person's message (see the section below); it is refused both while that dispatch has not reported back and when it returned after this one was sent. Each refusal emits `REVIEWER_SCOPE_BLOCKED`. |
| `review-freeze.ts` | PreToolUse | Project-wide (settings.json); on Claude Code and Codex inside the one tool-call guard registration | `Read\|Edit\|Write\|Glob\|Grep\|Bash` (self-filters to mutation-capable calls) | **Flow-altering.** Enforce the reviewer-module terminal-receipt ordering deterministically: a Write/Edit or shell mutation targeting a reviewer-bearing, not-yet-completed stage's reviewed output (declared `produces[]`/`optional_produces[]`, excluding summary-owned questions unless explicitly named by `review_artifact`) is refused (exit 2 + a redirecting stderr reason) while a fresh terminal review receipt covers it. Shell writes are inspected before execution because they do not pass through the Write/Edit audit feed and would otherwise preserve a stale receipt over changed bytes; a shell `apply_patch` with its patch in the command is a write of each file the patch names. Shares the engine's exact receipt scan (`freshReviewReceipts` in `aidlc-lib.ts`), so a recorded gate rejection, jump, workflow restart, or the person's Fix findings pick at a blocking gate sensor lifts the freeze automatically. A below-cap adversarial NOT-READY remains nonterminal and editable for repair; terminal NOT-READY under the effective class freezes like READY. Each refusal emits `REVIEW_FREEZE_BLOCKED`. Fail-open on every ambiguity; `AIDLC_DISABLE_REVIEW_FREEZE_HOOK=1` disables enforcement. The refusal, which the tool shows the person, says what was refused and ends with `Next:` and the `next` command, with no JSON; the guard-recovery ask the router would emit (see [Guard admission and recovery asks](12-state-machine.md#guard-admission-and-recovery-asks)) waits in the refusal record and that `next` hands it over once, and the write is never retried: when no turn of the person's since the last decision stands behind the write (one only answers used counts as theirs), the first refusal is the conductor's own step, to leave the document and quote the change at the next gate or Unit checkpoint; a repeat, or a write the person may have asked for, puts the typed remedies to the person |
| `write-audit-log.ts` | PostToolUse | Project-wide (settings.json) | `Write\|Edit` | Auto-log artifact writes to the `audit/` shards |
| `run-sensors.ts` | PostToolUse | Project-wide (settings.json) | `Write\|Edit` | Fire the active directive stage's resolved Sensors on matching writes (advisory; never blocks); a state-bound per-intent marker preserves attribution when unit-major execution runs ahead of `Current Stage` |
| `sync-workflow-state.ts` | PostToolUse | Project-wide (settings.json) | `TaskUpdate` | Auto-sync state file on stage task activation |
| `rebuild-stage-graph.ts` | PostToolUse | Project-wide (settings.json) | `Bash` | Bind a successful `intent-create` to that tool event's exact host session ID; when the session already owns another intent, write the one-shot fresh-session handoff receipt; then recompile `runtime-graph.json` on transition-class audit emits. First, when the Bash call was one literal engine orchestrate command whose stdout is exactly an `error` directive, relay `directive.message` byte for byte to the human (see [Engine error relay](#engine-error-relay)); otherwise, after the setter switched a check off in the person's name, hand the model its say-once order (the end of that section); and when it wrote neither, on Claude Code's interactive CLI, show the person the chat's marked lines (the end of that section) |
| `fold-usage.ts` | PreToolUse + PostToolUse | Project-wide (settings.json) | `*` | **Claude-only.** Fold the transcript's new token usage into the durable usage ledger every llm call: PreToolUse seals the completing main call and, before an engine boundary, every completed subagent call so lifecycle rollups are current; PostToolUse supplies the normal holdback fallback. Observe-only, never blocks; the Claude-Code transcript reader is wired only in the Claude harness, so on Kiro/Codex/opencode no producer runs and the ledger stays empty (every usage consumer degrades to no-data). `AIDLC_DISABLE_USAGE_TRACKING=1` disables it. See "Token usage and cost tracking" below |
| `validate-state.ts` | PreCompact | Project-wide (settings.json) | `*` | Validate state file, record `SESSION_COMPACTED` |
| `log-subagent.ts` | SubagentStop | Project-wide (settings.json) | (empty) | Remove one background-subagent ledger entry for the completing session and log subagent completion events. A forwarded `hook_event_name: "SubagentStart"` (Cursor's and Kiro IDE's adapters, which run no dispatch hook) records `SUBAGENT_DISPATCHED` instead and nothing else |
| `aidlc-continue-workflow.ts` | Stop | Project-wide (settings.json) | (empty) | **Flow-altering.** Enforce the forwarding loop on turn-end: run `aidlc-orchestrate next`, unless the record already shows the turn owes no step (a conversational ending turn, or work parked where it stands); allow terminal and human-wait outcomes, block ordinary pending work with an on-task continuation, and deliver each distinct engine `error` diagnostic exactly once with a best-effort `ERROR_LOGGED` row. Unknown directive kinds and all diagnostic-persistence failures allow the stop. Also allows the exact one-shot handoff after `intent-create`, or after `intent <name>` or `space <name>` selects another intent, when the session's original UUID and newly active UUID match the receipt that step wrote. A selected record with no `intents.json` row has no UUID, so its receipt names the space and record instead: the session must select exactly that record and carry no intent stamp (the switch clears the stamp it came from), or the stamp of the registry row the record has gained since. Allows legitimate turn stops when the current stage or active team Unit gate is awaiting approval (until the person's reply to it is on record by approve's own two presence checks) or revision, or `[-]` in-progress with either an unanswered question in the active directive's canonical or per-unit `<slug>-questions.md` or an unresolved logged `DECISION_RECORDED`; an open in-flight compose question, a fresh background-subagent entry for the current session, a step that still offers the Construction autonomy choice, and conversational turns are also allowed. Foreign-session, stale, and malformed background entries do not authorize a stop. Under autonomous Construction the background and compose carve-outs allow the stop only while a person is there (not under an unattended driver, `AIDLC_UNATTENDED=1`); there the logged-decision carve-out allows a question the agent logged for the person who is there, and under an unattended driver (`AIDLC_UNATTENDED=1`) only a checkpoint question (the verification command, a plan approval, a summary confirmation, a Construction policy change), the conversational carve-out is read the same way as elsewhere (a person who writes mid-run is present; every turn of an unattended run touches the engine; an unattended driver, `AIDLC_UNATTENDED=1`, keeps the old guard), and the pending-file carve-out is suppressed except for unit-major code-generation's mandatory Plan Approval. The autonomy-choice carve-out reads the offer from the run-stage and from each rules part leading to it (`offer_autonomy` on the part), since the probe restarts the rules at part 1; on a rules part it lets the turn end only when the agent's own active-directive marker is at the run-stage (it reached the step that asks), so a quit after an earlier part is still pending work. Ordinary pending work is recursion-bounded (no-progress counter + `stop_hook_active` under `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`; default 2 in an interactive run and 8 under autonomous Construction). No-op outside an AIDLC workflow |
| `session-start.ts` | SessionStart | Project-wide (settings.json) | (empty) | Inject workflow context on session resume. In a native install, a chat's start (never a compaction's, nor Cursor's per-prompt probe) in an unpinned project whose harness stamp an earlier release of this major wrote runs `aidlc config --quiet --harness <name>` for each such folder first, so each project catches up the next time it is opened; while a rebase, merge, cherry-pick or revert is under way there (`gitOperationUnderWay`), the refresh waits for a later chat's start; it holds the lock a plugin's sync holds from its copy to its commit (`PLUGIN_SYNC_LOCK`), so of the two that start with a chat only one rewrites AI-DLC's files in the project at a time, and when a sync is not through in 80 seconds the refresh is left to a later chat's start as well; when that changed files git tracks, the first reply offers once to commit AI-DLC's own files that still hold what it wrote (`unit commit-record --update`, worked out by `ownFilesToCommit` from the install record and git), each folder with its count, and to move a `repos.json` git tracks at the root into `aidlc/` in that commit (the refresh leaves it there, nothing staged; in a Unit's build the move alone), or says so in one line where that commit cannot run (on opencode, whose chats start without this context, the engine's next step puts either) |
| `session-end.ts` | SessionEnd | Project-wide (settings.json) | (empty) | Emit `SESSION_ENDED` on graceful exit to the intent recorded for that exact session; fail closed instead of using the shared active cursor when a UUID-backed workflow has no session binding |
| `aidlc-statusline.ts` | statusLine | Each person's own `.claude/settings.local.json`, once they choose it | -- | Show real-time progress in terminal |

Copilot CLI reads `.claude/settings.json` as repository settings too: it refuses the whole file when a PreToolUse, PostToolUse or PreCompact group has an empty matcher (hence `*` above), and it runs the hooks registered there. AI-DLC's work in Copilot is its Copilot install's own wiring (`.github/hooks/aidlc.json`), so `engine hook <name>` stands aside whenever Copilot CLI starts it for a Claude registration, with or without the Copilot install (`copilotRunsClaudeRegistration` in `core/tools/aidlc.ts`): it takes the payload, prints nothing and exits 0. Copilot also shows the file's `companyAnnouncements` at its start.

Before a Code Generation plan exists, `engine log decision` and `engine log answer` for `--stage code-generation --checkpoint summary-confirmation` are admitted as planning prerequisites, like the Plan Approval checkpoint. The log owner still validates the questions file, Unit and human reply. Summary confirmation grants no Plan Approval; source changes and developer dispatch remain subject to the plan guard.

**One process for the checks before a tool call.** A host starts every hook it
has registered for an event at once, each as its own process loading the whole
engine before its own filter decides there is nothing to do. Claude Code ran
four guard processes for one shell command that way, and Codex five (#2066), so
on a small machine a stage running helpers in parallel reached gigabytes and
died mid-stage. Both now carry ONE PreToolUse registration for those checks:
`engine hook guard-tool-call` on Claude Code (`harness/claude/settings.json`) and
the matcher-free `adapter codex guard-tool-call` group on Codex. The members are
the same hooks in the same order, each running for the tools its own matcher
selected, so a read reaches exactly the checks it reached before and only a
write, a shell command or a dispatch reaches the plan-approval guard. On
Windows Claude Code also runs shell commands through its `PowerShell` tool: the
Claude row and every member that reads `Bash` match it too, and the group hands
each member such a call as `Bash` marked `aidlc_shell: "powershell"`, as the
Kiro and Copilot adapters mark theirs, so each guard reads the command as
PowerShell runs it (#4698). Every
member runs even after one refuses, as the host ran every hook; the call is
refused when any member refuses, carrying each refusal once; and a member that
fails on its own refuses nothing, exactly as its own failed process did. The
member table is `HOOK_GROUPS` in `core/tools/aidlc-command.ts`, which the doctor
reads too, so the registration and the hook files it stands for cannot drift
apart. The `fold-usage` row (Claude only) and the subagent rule delivery keep
their own registrations. Changing a registration changes what the host must
trust: Codex asks the person to trust the project's hooks once more after the
upgrade, and Claude Code picks the new row up at its next start.

**The same refusal over and over stops the turn (Claude Code).** An agent that
retries a refused call instead of reading the refusal spends tokens on every
try (#1344). When the `guard-tool-call` group refuses the same call (same
tool, same input apart from its `description`, same agent) for the same reason
five times in a row in one chat, its deny decision also carries
`continue: false` and a
`stopReason`, so Claude Code ends the turn and shows the person: "AI-DLC
stopped the agent: it tried the same Bash call 5 times in a row, and AI-DLC
refused it each time for the same reason. Ask the agent why, or tell it what to
do next." A call the group lets through, a different refusal,
the stop itself, and each message the person writes start the count over (the
`fold-usage` row beside it does not), so the agent's first try after the
person answers is never the one that stops. The Stop hook that runs after the
stop lets the turn end, under Continue automatically and in a run nobody
attends too, so it never carries the turn straight on with "AI-DLC is carrying
on". In a helper agent, Claude Code stops only the helper: the conductor gets
the helper's result and carries on, and the person may not see the line. Only
the conductor's own run of identical refusals ends the person's turn, and its
Stop hook works as before. The count is one small file per chat in
`aidlc/.aidlc-engine/sessions/refusal-streak/`, written only once the engine
folder exists (`core/tools/aidlc-refusal-streak.ts`). The other harnesses
refuse each call as before.

**AI-DLC's own command in another spelling (Claude Code).** The copy
channel's settings allow AI-DLC's tool commands in their relative spelling,
after the copy launch's two Bun options
(`Bash(bun --config=.claude/tools/aidlc-bunfig.toml --no-env-file .claude/tools/aidlc.ts engine *)`,
the same for `aidlc-utility.ts *` and the rest of the list), and
Claude Code matches a Bash rule against the command text as written, so a helper that named
the project's path in full was asked about a step AI-DLC runs for itself. When
every check in the group passed and none printed anything, the group answers
`"allow"` (with no reason text) for two spellings: a command whose relative
form an exact or `<prefix> *` rule in the project's own `settings.json` allow
list holds, with this project's `.claude/tools/` folder named by its absolute
path (a POSIX path, or a Windows drive letter with either slash) and the
launch's config file this project's own, by either path; and the one
compound read of AI-DLC's record helpers were seen to run (`cat` of files in
the project's `aidlc/` folder, `echo`, and `git -C <project> rev-parse HEAD`,
joined by `;` or `&&`). Anything else gets no answer and Claude Code asks as
before: another project's tools, an assignment or wrapper in front of `bun`, a
`cd` first, a `--project-dir` naming another folder, a pipe, a redirect that
writes, or any other part. Claude Code applies deny and ask rules over a
hook's allow, but a Bash rule written for AI-DLC's own spelling never meets the
absolute one, so a deny or ask rule that could be meant for these commands
(one naming `aidlc`, a `Bash` rule naming `bun` or `.claude`, or for the read a
`Read` rule)
in the project's `settings.json` or `settings.local.json`, the user's
`settings.json`, or a managed settings file also means no answer, and so does a
team taking a rule out of the list. Policy that arrives by MDM, the Windows
registry or the server cannot be read by a hook. The rule is
`claudeAllowsOwnCommand` in `core/tools/aidlc-claude-own-command.ts`.

**The code plan question's box shows the plan (Claude Code).** Claude Code's
question box shows only what the agent put in it, and agents asked "Approve the
code plan?" with the choices alone. So the same row also runs for
`AskUserQuestion`, which none of its members matches: when the box asks the
open, unanswered code plan question alone, offering its choices, the group
answers with `updatedInput` (no permission decision, no reason text) that puts
the plan's summary lines and its `Full plan:` path under the agent's own
question, the lines the engine hands over in `plan_approval.targets` and writes
in the questions file, the line naming the repositories the plan names files in
(work with several repositories) and the line naming source that already changed
when the engine adds them. A question about several Units gets each Unit's name
and its `Full plan:` path, with those two lines once, and no summaries: the box
does not scroll, and a short window (an editor's terminal panel) would show the
last plan alone as if it were the only one, so each Unit's summary, an Adds line
among them, is read in the plan file the box names. A line (or the plan's path)
the agent's question already shows is not added again. Claude Code shows 2,000
characters of a box's question, so past that a plan shows only its path (with
the repositories line and the changed-source line), and past that nothing is added. The choices, their descriptions and the
engine's `question` stay as they were. The human-turn hook takes the lines off
again when the answer comes back, so the pick, the person's own words and
`QUESTION_REPLIED` read the box as the agent asked it. Any other box, another
harness, and any failure leave the call as the agent wrote it, with nothing
printed. The rule is `planQuestionBoxInput` and `planQuestionBoxAsAsked` in
`core/tools/aidlc-plan-approval-ask.ts`.

**A stage gate's box shows what the stage produced and the gate's own lines
(Claude Code).** On every Claude Code entry where the hooks run (the terminal,
the Agent SDK), a single-choice box that offers the gate's own two choices,
Approve and Request Changes, while exactly one stage awaits approval, and no plan
change is in flight (the composer's own Approve, Edit the plan, Reject question,
for new work or a plan change, gets no such line), shows, right under the agent's
question after a blank line, the
gate's line of what the stage produced ("<Stage> is ready for your review. It
produced <files>, in <folder>/."), read from the files on disk when the box is
asked, so the person reads it before they answer even when the agent opened the
box before its summary. The step still carries that line as its narration. It
is left out when the agent's question already holds it, when it names nothing
(none of the stage's files on disk), and for a stage that writes a folder per
Unit (the open gate's record names no Unit). When the box cannot hold
everything, that line gives way first: the gate's own lines and a reply line go
in without it as before, and only when those do not fit either does the line
come back with the gate's own lines, the reply line waiting for the Stop hook.
The engine module that
builds the line loads only for such a box (`gateBoxAsked` in
`core/tools/aidlc-plan-approval-ask.ts`, `openGateProducedLine` in
`core/tools/aidlc-orchestrate.ts`).
In Claude Code's interactive CLI (`CLAUDE_CODE_ENTRYPOINT` is `cli`, not unattended), the
step that shows a stage's approval gate hands the agent none of the gate's own
lines for the person (the state tool's notices for the gate, the no-git line,
what a plain Approve leaves open): they are kept for the chat, and the same row
puts them under the agent's question (after the line of what the stage produced)
when the box asks this work's open gate, each after a blank line, word for word. A review check offer and an ordinary line kept from elsewhere
stay on the step for the agent to say. When the step is written the agent's
question does not exist yet, so the lines kept are the whole ones that fit in
2,000 characters beside a 500-character room for it (`gateLinesThatFit`); the
rest stay on the step, said before the question. A box that is the code plan
question, an engine ask or a logged decision is left alone, and an agent
question past the room leaves the box as written, the lines waiting for the
next step. A line kept for the reply (a landing settled by hand, a plan closed, the person's messages a step left out) goes
after the gate's own lines when both fit, or after the line of what the stage
produced when the gate has none, and the answer takes what the box showed. The human-turn hook takes the lines off the list when the box's
answer comes back, and `QUESTION_REPLIED` keeps the box as the person saw it.
The lines a box holds are marked as shown when it is filled, so when Esc closes it (none of AI-DLC's hooks runs then) or nobody
answers, the agent gets them with the person's next message.
The no-git line counts as said for the project only once a box's answer or a
written step carried it. Under the SDK, `claude -p`, unattended and on every
other harness the step carries these lines as before. The rule is
`gateNoticesInBox`, `gateNoticeBoxInput` and `gateNoticeBoxShown` in
`core/tools/aidlc-plan-approval-ask.ts`.

**A Unit's checkpoint question shows what a plain Approve leaves open (Claude
Code).** In the interactive CLI, not unattended, the box that asks this chat's
open checkpoint question of one Unit, offering Approve and Request Changes with
or without a further choice, shows the line naming the open review points under
the agent's question, after a blank line, and nothing else. It is worked out as
the box opens, so the same question shown again has it again. The line goes
there when it fits in 2,000 characters beside 500 for the question and the
whole check command (`unitLineGoesInBox` in
`core/tools/aidlc-review-brief.ts`); past that `bolt checkpoint --action ask`
leaves it to the shell hook, which shows it under that call. When the agent's
question, a blank line and the line come to more than 2,000 characters, the hook
refuses the call and tells the agent how many characters its question may have
beside that line, worked out for each call: Claude Code (2.1.358) refuses a
question past about 2,000 itself, opens no box and does not tell the agent how
much room its question has beside the line. The box of a question that fits
shows the line; the same call refused five times in a row stops the turn, as
above, and this stop shows the kept line under its own words
(`unitLineForStop`), since an approval typed next would pass without it. The
copy `ask` keeps for a question asked in plain text, shown by the Stop hook, is
taken by the box's answer, and no hook shows it once this chat no longer has
that question open. The line is marked as shown when the box is filled and when
that stop shows it, so the agent gets it with the person's next message
(`record-human-turn.ts`); a line taken off unshown is not. A batch's question, a box of several questions and every
other box go out as written. The rule is `unitQuestionBoxAnswer` in
`core/tools/aidlc-plan-approval-ask.ts`.

**The plan question's box names the stages a custom plan skips (Claude Code).**
When a custom plan skips a stage, the plan check's line for it (`skipped_note`,
for example "This plan skips Functional Design, which NFR Requirements, NFR
Design and Infrastructure Design use.") goes under the agent's question, after
a blank line, in the first single-choice box the chat that asked for the plan
opens after the composer's plan is kept and before the answer to the plan
question (that chat's next message or box answer on record), on every Claude
Code entry where the hooks run. The box is recognised by the plan the composer
record keeps, the time it was kept, the chat that asked the plan question and
that chat's messages on record, never by what the question or its choices say.
A plan that matches a stock plan, another chat, a box asked after the answer to
the plan question, the code plan question, a protected Construction question, a
question the agent logged, a question with no room for the line in Claude
Code's 2,000 characters, a box of several questions and every other harness
leave the box as written, and a plan question asked as text has no box to fill.
The compose step still tells the agent to say the line after the plan line, so
a person can read it twice, and can read it before they answer even when the
agent leaves it out. The plan question's box comes before a stage gate's, so a
chat that asks for new work while its own work waits at a gate gets this line or
none, never the gate's. The person's message record keeps the box as they saw it. The
rule is `keptPlanSkippedNote` in `core/tools/aidlc-graph.ts` and
`composedPlanBoxAsked` and `composedPlanBoxInput` in
`core/tools/aidlc-plan-approval-ask.ts`.

Before probing `next` in a shared engine session, the Stop hook preserves a
current guard-recovery question while the person selects a remedy or supplies
required follow-up feedback. This wait also applies in autonomous Construction
when a guard requires human input. A ready response or a stale or superseded
question does not authorize this wait.

For Plan Approval and the three protected Construction decisions, the human-turn
hook additionally records the offered response, not just presence. It selects
`recordPlanApprovalHumanResponse` or the unified `recordProtectedHumanResponse`
from the session's challenge file, never both. Conflicting challenge files are
deleted with their responses and no choice is recorded. The protected mailbox
uses `protected-question-<sessionSegment>.json` and
`protected-question-response-<sessionSegment>.json` under
`aidlc/.aidlc-engine/sessions/plan-approval/` (or the delegated worktree runtime directory).
Questions bind the kind, session, random challenge ID, canonical target digest,
and offered choices; answers bind the session and challenge ID and are consumed
only after the owning audit append succeeds. A session with neither file takes a
Unit or batch checkpoint, verification command, or Construction policy question
another chat asked, when its `DECISION_RECORDED` row is the newest question
asked and nothing has answered it: the question, and any reply kept for it,
move to this session's mailbox, so the person may answer it in any chat, in one
reply. An older question, or one asked before another question, never moves.

For a question minted by `log decision`, rendered picker text must match the
exact `--decision` digest when supplied in `tool_input.questions[].question` or
`tool_input.question`. Codex preserves its `request_user_input` tool input when
forwarding a structured selection. A reply without rendered text relies on
exclusivity: a new `log decision` withdraws the invoking session's protected
question, or all sessions' questions if neither `--session` nor process ancestry
resolves the owner. A `log decision` that is not itself a verification
command, Construction policy or code plan question (the agent's own question,
such as a side question at a Unit checkpoint) leaves in place a protected
question the person already replied to in the chat it names, so the choice
they made is recorded without asking again. A lifecycle `gate-start` withdraws all protected questions
before `STAGE_AWAITING_APPROVAL`. Plan Approval keeps its separate runtime format;
minting either kind removes the other's challenge and response, but ordinary
decisions and lifecycle gates do not withdraw Plan Approval itself.

On a submitted prompt with a session, `normalizeRetiredGuardPolicyField` runs
before the typed switch on that same prompt. It renames a sole retired
`Change Control: relaxed|off` line to `Guard Policy`, preserving the value and
source label without a policy audit row, and emits an `additionalContext`
migration note. The state digest treats the two field names identically, so
the name-only rename preserves issued directives and their bound authority.

For fence and Guard Policy switches, the human-turn hook applies nothing. A
typed `/aidlc` line is recorded whole in the message record, with its settings
as the engine's own parser reads them (`parseNextFlags`), and the agent reads
the line: its first `next` names the setter (`engine config set <key> <value>`)
and the agent runs it in the same turn, once: `next` marks the line as handed
out (a runtime record beside the creation grants) whether the agent passed it
or a bare `next` took it, so a setter that changes nothing is never named for
the same line again, and the bare `next` after it is the work's own step. The setter (`applyIntentSettings`,
`handleConfigChange` in aidlc-utility.ts) resolves the selected piece of work
through `resolveWorkflowSelection(projectDir, { sessionId, space?, intent? })`
using only the selectors the agent passes; omitted selectors use that chat's
workflow selection. A named intent that does not resolve is refused.
Lowering a check is the person's call: the setter applies it when a turn of
theirs is on record since the last decision (their typed line is that turn),
and its line says what changed, as asked in the chat; with no turn of theirs it
refuses with the line below, and under `AIDLC_UNATTENDED=1` it refuses outright.
With no work selected for the chat (none exists, or other work is there to pick
up), `next` names the setter first, and it keeps the setting for the work the
chat picks up or starts next (`keepSettingsForNextWork` in aidlc-guard-switch.ts:
the same records creation reads, written by the setter instead of the hook) and
says so once: `Guard Policy (it sets how many checks run) is relaxed for the
piece of work you start now (set by you).`, `The review freeze check (it stops
edits to work you already approved) is off for the piece of work you start now
(set by you).`; `guard.<fence> on`, or Guard Policy `strict`, typed before the
work exists withdraws it. Depth, test strategy, review and the ceremonies typed
before any work are kept the same way, and creation takes them when its command
carries none. Picking existing work instead (`intent <name>`, or a space switch
landing on its one piece of work) applies what was kept there through the
setter (`keptForPickedWork`), said once after the line naming the work, and
spends it; a setting kept while a new-work question was open stays that
work's. A Unit's take does the same on the build it starts or carries on:
intent create spends nothing for it, and once the lead's plan is written on
the build the take runs `config kept` (`config-kept`), which applies it through
the same setter and names, for the take's line, each setting the build now
reads otherwise; a setting the person kept is never named as the plan's.
Typed in the same message as a request, a lowering flag rides the
engine's answer commands to creation (`carriedCreationFlags`), which takes it
under the same rule (`handleIntentCreate`), so the open work's settings never
change from a line that describes new work. A flag typed with the person's
reply to the open code plan question (`/aidlc --guard-policy off approve the
plan`) is for the work in progress: `next` names the setter beside the plan
question's answer step, and the agent runs both.
Memory-held strict refuses with the memory file named, at the setter and at
creation alike. A lowering typed on the person's line under it is never handed
to the setter: `next` says the team's line itself, naming the file, and applies
nothing; a check typed off with new work stays on at creation, which goes ahead
and says the team's line on the next step. A lowered Guard Policy or plan
approval off typed with new work is left off the creation command `next` names
(`createPrintDirective`), so the work starts at strict and the team's line is
said once on the next step.

There is one parser of a typed `/aidlc` line: `parseNextFlags` in
aidlc-orchestrate.ts, the one `next` reads its own arguments with. The hook
runs it on the words after the entry (`/aidlc`, `$aidlc`) only to fill the
message record (`settings` as `{ key, value }` pairs in the config setter's
names, the `words` after the flags, and the `route`); a line the parser refuses
keeps the words and no settings. The hook decides nothing from the parse but
the turn's `Reply: command` mark (no words after the flags, or words behind an
unquoted `--`). What a token means, which work a flag is for, and whether a
sentence is a question are the agent's to read; `next` names the exact command
for each reading (a reading step for a token it does not take, the setter for a
setting, the answer command for a reply), and the agent runs it. Plain chat
never meets a tool reader: the confirmation words `guard policy relaxed|off`
and every other phrasing are the person's words, recorded whole and read by the
agent, which runs the setter they ask for.
When a typed command lowers a guard, the setter the agent runs validates and
applies all companion intent settings in the same transaction; the hook applies
nothing. A malformed command or invalid companion changes nothing.
When the person asks in their own words to lower a check, or picks a guard's
`lower-fence` remedy, the conductor runs the setter itself.
CLI setters perform no switch-authority session lookup. They lower when the
command names the message the person asked in (`--message <id>`, proved by
`proveMessage`), when the person typed the switch on their own line, or ran the
setter at their own terminal, after the memory-strict and unattended checks. An already-off fence or identical policy word
already marked `set by you` needs no key, and `fenceKeyBypassed` (the fixture or
harness-launch presence bypass) still applies.
Hooks run on Windows too, so every harness that forwards the prompt supports
the typed switch.
A `lower-fence` remedy is a `command` remedy: its `operation` is
`{kind: "lower-fence", fence}` and its `command` is the setter, which the
conductor runs once the person picks it.

The human-turn hook is activated only through the dispatcher's hook route,
`aidlc engine hook record-human-turn`. It does not authenticate who launched
the dispatcher. Hooks and tool calls run as the same user, and no harness gives
a hook an identity a same-user process cannot copy.
The [state-transition guard](#pretooluse-aidlc-state-transition-guardts) uses a
runtime-integrity check to refuse recognized direct and indirect tool-call
routes to the hook and its records, including paths, environment assignments,
inline and wrapper scripts, argv arrays, aliases, shell functions, and written
content. A route is a concrete import, require, or execution of a hook module;
a script, comment, string, or document that merely names one is not.

The check also refuses direct write-tool replacements and recognized shell
overwrites, moves, or removals of installed enforcement components, even when
the replacement is harmless-looking pass-through code. Protected locations
include the installed `hooks/` tree, `tools/aidlc.ts` and `tools/aidlc-*.ts`
engine/security modules and dispatchers, native adapters, and named hook registrations such as
`hooks.json`, Claude's `settings.json`, Kiro's AIDLC agent files (`.kiro/agents/aidlc*.json`, and the
`.md` agents whose frontmatter carries their tool grants in the Kiro IDE and Kiro CLI v3 layout), and Copilot's
`.github/hooks/aidlc.json`. Removing their containing installation directories
is refused too. The intent audit trail (`<record>/audit/`) is protected by the
same check: only the framework's tools append to it, and a direct write from
the model's tools is refused with the owning commands named (see the
state-transition guard section below). A small explicit set of official engine entrypoints may load
hook helpers; an arbitrary script gains no exemption merely by being stored
inside a harness directory. Scope definitions and mutable compiled workflow
data remain subject to their existing rules.

Use normal engine commands for workflow work. For installation maintenance,
`aidlc update` updates the machine runtime, and each project catches up the next
time it is opened (`aidlc config` configures a project or refreshes its installed
files by hand); open work carries on. To intentionally repair
or replace enforcement files directly, stop the agent workflow and use an
external terminal or editor, then restart the session. Lowering a workflow
fence does not authorize those file replacements. Framework development edits
belong in the authored `core/` and `harness/` trees; installed/generated copies
are not the development surface. This path check does not attest existing
installation contents or intercept every possible programmatic filesystem
mutation, and it introduces no new approval mechanism.

Known limitation: shadowing a runtime API with a function-scoped
`var` declared inside a nested block, or replacing an imported process API
through a literal computed member such as `childProcess["exec"] = mock`, can
still cause false refusals for launcher-shaped mock data. Use distinct mock
receiver names or dotted assignment (`childProcess.exec = mock`) for a literal
mocked member.

This is defense in depth. The harness's permission model and the person's
review of what the agent runs are the outer boundary.

#### Kiro IDE adapter

When UserPromptSubmit carries a typed fence or Guard Policy switch, the adapter forwards it to the core human-turn hook, which records the message under the payload session and applies nothing; the agent runs the setter `next` names (the adapter hands any hook context to the agent in the same `hookSpecificOutput` envelope it uses for session-start), and shell setters are not run inside the adapter.
On empty-prompt builds such as IDE 1.0.242, the per-turn `prompt-empty` marker makes the adapter refuse lowering shell commands (exit 2 with stderr), including environment-prefixed invocations, summary confirmation `off` on a `config set`, `config-change`, or `scope-change`, and a `config set` whose trailing `--<key> <value>` pairs carry either lowering. `verb-intercept` emits a once-per-session capability note explaining that active work cannot be lowered on that build and directing the person to update Kiro IDE or start new work from a lower-default scope. For summary confirmation and for plan approval, the refusal and the note first name the project-wide terminal command `<invoke> config flags --bypass AIDLC_DISABLE_SUMMARY_CONFIRMATION --local --yes` or `--bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD` (`--clear-bypass` undoes it), which works on the running work too because recording it refreshes no project files, then say that after updating Kiro IDE the person can type the switch instead. Raising to `strict`, turning a fence or summary confirmation `on`, and creation flags remain available.
Before forwarding an empty prompt, the adapter performs the same field-only
normalization and prints its migration note because some builds discard core
hook output. Its capability note also explains that automatic rename.

With Kiro IDE Workflows on, Kiro sends its own prompts through UserPromptSubmit with the same payload keys as a typed one (measured on 1.2.37): the workflow creator's brief under the chat's `session_id`, each step's brief under the step's own `session_id` (while the hook's `KIRO_SESSION_ID` still names the chat), and the finish notice that wakes the chat. The `record-human-turn` target decides who sent the turn before any session bookkeeping (`kiroTurnOrigin` in `aidlc-lib.ts`): Kiro's own chat record for the payload's session marks a message Kiro made with `_meta.kiro.syntheticUserMessageReason` and a typed one with `_meta.kiro.userMessageTag`; Kiro saves a step's brief, and the creator's, with no mark, so the brief's opening sentence is matched whole and anchored when the record says nothing; the finish notice is marked in the record however the workflow ended. A `session_id` other than `KIRO_SESSION_ID` decides nothing by itself: the variable named the chat even for the step's prompt, so it may not name the tab a message came from, and a message typed in another chat tab must stay the person's. A host's turn starts no session, is not remembered as the chat, opens no turn, and is forwarded with `origin: {kind: "host"}` so the core hook writes `HOST_TURN` and nothing of the person's. The Kiro CLI adapter's `verb-intercept` does the same with Kiro's chat record and the `[SYSTEM] Sub-agent synthesis:` opening (the prompt a newer kiro-cli injects after a sub-agent returns, as reported; its text beyond the opening is not captured yet). Anything unknown is the person's turn.

The one PreToolUse registration, `guard-tool-call` (Kiro CLI on its v3 engine
runs the same registration), runs its checks
(plan-approval, review-freeze and state-transition guards) and the two hooks
that catch up with the command before the call (`rebuild-stage-graph`,
`sync-workflow-state`) inside the adapter's process, as on Codex and Copilot:
imported from beside the adapter through `runHookHere`, with the project pins
its child would have been given set only while a hook runs. A hook that cannot
be imported runs as a child as before; every other core hook the adapter starts,
the human-turn hook among them, keeps its child. Run as children, the five would
cost one card up to six engine loads instead of one (#4779).

#### Copilot adapter

Copilot forwards UserPromptSubmit to the core human-turn hook even before a
state file exists, so Guard Policy `relaxed` or `off` and plan approval `off`
are kept for the piece of work this chat starts next, and any other first-use
fence switch gets the instruction to create the piece of work and type it again.
Its human-sequence coordination marker still requires an existing state file.

Before a tool call the one PreToolUse registration, `guard-tool-call`, runs the
state-transition, reviewer-scope, review-freeze and plan-approval guards that
the call's tool reaches, in that order, and the first refusal ends the call.
Each guard's core hook runs inside the adapter's process, as on Codex: imported
from beside the adapter through the runner both adapters share (`runHookHere`
in `aidlc-lib.ts`), with the environment its child would have been given set
only while it runs. A guard that cannot be imported runs as a child as before;
the stage-rule rewrite, the human-turn hook and the PostToolUse hooks keep
their child. Run as children, the four would cost five engine loads per shell
call instead of one, and on Windows every process start is slow.

Every subagent launch is one dispatch. VS Code's subagent tool is `runSubagent`
(`{prompt, description, agentName?, model?}`); the CLI's is `task`
(`{agent_type, prompt, description, name?, model?}`), which PascalCase hooks
see as `Agent`. The adapter maps `runSubagent`, `task`, and `Task` to `Agent`,
reads the named agent from `agent_type`, `agentName`, or the Claude-shaped
fields (compared without regard to case), and runs the same two checks as
before. The stage-rule rewrite (`deliver-stage-rules.ts`) delivers rules to a
launch that names an AI-DLC agent, and the Code Generation Plan Approval check
(`plan-approval-guard.ts`) refuses a launch of `aidlc-developer-agent` with no
approved plan, with the same reason and remedy on both surfaces. A launch that
names no agent, or a non-AI-DLC one, gets neither; during Code Generation its
own file and shell calls still meet the plan check. The core hooks read the
agent from `subagent_type`; the adapter adds that key for them only and hands
the rewrite back in the host's own input shape, as top-level `modifiedArgs`
(the CLI's field) and `hookSpecificOutput.updatedInput` (VS Code's).

VS Code also fires UserPromptSubmit for every `runSubagent` subagent: the
payload is `{prompt}` plus the shared session fields, with the agent's brief as
`prompt` and the parent chat's `session_id`, sent right after SubagentStart.
The Copilot CLI fires it for every `task` subagent as the first prompt of the
subagent's own session: right after SubagentStart, with the same fields as a
prompt the person types, and as `session_id` the subagent's own id (the one
SubagentStop later reports as `agent_id`) on 1.0.95 and later, the task call's
id on 1.0.74. Nothing in either marks it as the agent's. The dispatch's
PreToolUse carries the same text, so for each allowed launch the adapter
records SHA-256 digests of the brief as delivered (after the rule rewrite) and
as first written, in the temp file
`aidlc-copilot-briefings-<user>-<project hash>.json`. The user part is the uid
on Linux and macOS (one `/tmp` serves every user there) and a hash of the user
name on Windows, and the project hash is the same drive-letter normalized key
as the subagent ledger and its lock. A `runSubagent` launch's record also names
the chat that launched it, and only a prompt in that chat matches or spends it:
the brief arrives under the launching chat's session, so the same words
submitted in another chat on the project are that person's. Any other launch's
record, the CLI's `task` among them, names no chat: its brief arrives under an
id the launch cannot know, and spends the record from whichever session it
arrives in. The record keeps the newest 64 launches; a launch's record lapses
after 30 minutes and is spent when its brief arrives. Only digests are stored,
never the brief text.

Every read and write of the record happens under the subagent ledger's lock,
so a reader never races a writer's rename (Windows refuses to replace a file
another process has open). A transient write failure is retried; when the
record still cannot be written, the launch is denied with a retry instead of
starting a subagent whose brief would later count as the person's turn. A
UserPromptSubmit whose prompt matches a recorded digest (line endings and outer
whitespace aside) never reaches the core hook: no `HUMAN_TURN`, no kept gate
words, no answer to an open question, no typed switch, and no human-sequence
advance. When the lock is busy, the adapter tries one plain read. Every launch
writes the record before its subagent starts and a spend never removes the
file, so a missing record reads the same as one that cannot be read. A prompt
that matches no record while the record still holds a launch from the same chat
(only a VS Code `runSubagent` record names its chat), or that arrives when the
record cannot be read, while a subagent started in the same chat within the
last 5 seconds (the subagent ledger says so) is not counted: it is almost
certainly that subagent's brief, whether VS Code changed the brief's text or
the record is unreadable, and a message the person did type in that window is
asked for again. Any other prompt counts as before, including one typed while
the subagent still runs. On the CLI a brief never arrives in the launching
chat and its record names no chat, so there a prompt the record can be read
for always counts, however soon after a start it comes.

Each prompt the 5-second window holds back leaves an advisory
`SUBAGENT_PROMPT_UNMATCHED` audit row (`Counted: no`, with a Reason naming
whether no brief matched or the record could not be read), so a change in the
text VS Code sends is noticed. The row never carries the prompt.

A match only ever withholds a turn. On both surfaces the subagent's own prompt
spends its record, so a false positive needs the person to type a brief
verbatim before its subagent starts: in the launching chat in VS Code, in any
chat on the project on the CLI, where a launch's brief arrives about a second
after the dispatch.

A chat that compacts is handed the workflow contract back with its next tool
result. Copilot runs no `sessionStart` for a compaction (its sources are `new`,
`startup` and `resume`), does not process `preCompact` output, and drops the
`additionalContext` a session start injected, because compaction rebuilds the
message list from the summary and a token-bounded tail
(`github/copilot-cli#5225`, measured on 1.0.99-2 and 1.0.100-1). So the
"AIDLC WORKFLOW ACTIVE" block, the engine route and the CLI rules the chat was
working from would otherwise be gone until the session resumed. Its
`postToolUse` output is delivered to the model, so the adapter writes
`aidlc/.aidlc-engine/sessions/copilot-compacted` at the PreCompact it does receive and,
on the next tool result, spends it: it runs the core SessionStart hook with
`source: "compact"` and prints that render as the event's `additionalContext`.
Only a successful call spends it (a failed one fires `PostToolUseFailure`,
which the install does not register), and a call the adapter can place inside a
live subagent does not, so the contract reaches the chat rather than the helper
it dispatched. The stamp is the project's, not one chat's, because Copilot's
tool-call payloads carry a per-call session id where a chat id is needed. Once
per compaction the model reads the state block, the engine route and the CLI
rules as the pre-compaction chat held them, and the chat's own sessionStart
(when it comes) renders the same thing and drops any stamp still waiting.

#### Codex adapter

Codex starts every handler that matches an event at once. Before a shell
command, `.codex/hooks.json` registers one matcher-free PreToolUse group,
`guard-tool-call`, and the adapter runs its four members in that one process, in
order: the state-transition, reviewer-scope, review-freeze and plan-approval
guards, each as the same case it ran as its own handler, and each guard's core
hook runs inside that process too (imported from beside the adapter and called,
never spawned as a second engine). Every member runs even after one refuses; the
call is refused when any member refuses, with each refusal once on stderr, exit
2 and nothing on stdout (on Windows, where Codex runs a call whose hook exits 2,
the same words go as exit 0 with a `permissionDecision` of `deny` on stdout, which
Codex holds and shows the agent in the same frame; `deliver-stage-rules` refuses
the same way), and when every member lets it through nothing is printed: the
command runs with the words the agent wrote (Codex gives it the session as
`CODEX_THREAD_ID`, which the tools read), so the shipped
`.codex/rules/default.rules` prefixes match it. A member that fails on its own
refuses nothing. The PostToolUse `rebuild-stage-graph` target
runs its core hook the same way. Five handlers that each spawned a child engine
cost nine engine loads per shell command, which on a small machine running
Codex's six sub-agent threads reached gigabytes and ended runs mid-stage
(#2066); one process costs one. Each member keeps its own `tool_name`
self-filter (Bash, apply_patch, and spawn_agent naming the developer agent), so
there is no matcher for a renamed Codex tool to miss, and the guards' heartbeats
still beat in the record before each engine command. Codex trusts hooks by
their registration, so this change asks the person to trust the project's hooks
once more on upgrade (see the Codex guide).

Codex runs UserPromptSubmit for every input to a thread, including a
subagent's: the brief `spawn_agent` sends and each follow-up the agent sends it
arrive as `prompt` under the root `session_id`. A thread-spawned subagent's
payload carries `agent_id` (its thread id) and `agent_type`; prompts in the
root thread never carry either. Codex's internal reviewers (the `/review`
reviewer, Guardian auto-review) run as their own threads under the same
session id without `agent_id`, but their `transcript_path` is their own
rollout file, `rollout-<timestamp>-<thread id>[_<rollout id>].jsonl`, and the
root thread's id is the session id. The adapter's `record-human-turn` returns
before the core hook when a UserPromptSubmit carries a nonblank `agent_id` or a
rollout path naming another thread, so those prompts record no `HUMAN_TURN`,
no kept gate words, no answer, and no typed switch. A transcript path in any
other form decides nothing. A `request_user_input` answer is the person's own
choice and is read as before, whichever thread asked. An answer in the other box
Codex offers on some models, `request_user_input_async`, comes back as a new
prompt wrapped in Codex's `<send_user_message_question_reply>` envelope (a JSON
list of answer, question and question id); the adapter forwards the answers in
it, each whole and one per line, as the prompt (`questionReplyWords`), so they
are kept and read like a reply typed in the chat. Any other prompt, an envelope
with words around it included, goes on as it came. When Codex's question box
runs out (about two minutes in default mode) it returns no answers,
`{"answers":{}}`. The adapter forwards exactly that shape to the core hook,
which records `QUESTION_UNANSWERED` instead of a `HUMAN_TURN`: the row spends
any earlier turn, so an answer or approval logged before the person replies
again is refused, and the hook tells the agent to ask the same question again
in its reply rather than in the box. A box that comes back with an answer, on
Codex or Claude Code, also records one `QUESTION_REPLIED` row per question,
with the question as shown and the reply as given, and the `Question Id` of the
open question in that chat whose exact text the box showed. When the ordered
picker labels match the logged choices, the reply row carries the question's
recorded `Recommended` choices. The fallback reads a trailing "(Recommended)"
mark from picker labels and keeps the choice with the mark removed. The row decides
nothing and spends no turn. Each `HUMAN_TURN` also carries the ids of the
questions still listed where the person replied (`Open Questions`) and a digest of
each entry of the stage's questions file with its answers blanked (`Questions
Digest`), read from one small index the audit writer keeps; nothing decides on
them yet. A stage's own questions stay listed until the stage's gate is
approved, answered or not, so an id there does not mean the question is
unanswered. A Codex box the person submits with a question left
unanswered (Codex returns that question as an empty list) is still their reply
when another question carries a pick: those picks are recorded, and the blank
question gets no row. An answer the agent records with `log answer` carries the
person's latest kept words as `Person Reply`.
A setter that lowers one of the person's checks quotes their words, and records
them as `Person Reply`, unless the command carrying it out is one they ran
themselves: `commandAtPersonsTerminal` (`aidlc-record-core.ts`) answers that, from a
terminal they are typing at with no chat identity on the command (an agent's tool
call arrives with pipes on both ends, and Codex marks the commands it runs). A
command of theirs at a terminal belongs to no chat: it is still their own act and
still applies, the line reads `set by you`, and no message of theirs is quoted or
kept beside it (the same rule words the project switch record, so a later chat
claims nothing either). Which session is running the command decides nothing
here. Ancestry resolves the same session for a terminal open beside a chat, so it
cannot tell them apart, and it fails closed under load, which would drop the
person's own words from their record for no reason they could see. A harness that
ran a tool call on a pseudo-terminal would read as the person's own terminal and
lose the quoted clause; nothing else about the switch changes.

### Shared Characteristics

All seventeen TypeScript hook sources:

- Are written in TypeScript and invoked through the channel's dispatcher
- Do not need executable permissions — work identically on macOS, Linux, and native Windows PowerShell
- Receive JSON on stdin from Claude Code
- Use native JSON parsing (no `jq` dependency)
- Exit with code 0 on success or when skipped (the `Stop` hook also exits 0 when it blocks — the block is signalled by a `{"decision":"block"}` JSON object on stdout, or, for the carrying-on line on Claude Code 2.1.163 or later, by a Stop `hookSpecificOutput.additionalContext` object, which Claude Code shows as feedback rather than an error and continues the turn on the same way; the four PreToolUse control hooks signal an unrecoverable or retryable refusal with exit 2 + the reason on stderr; on Claude Code the `aidlc engine hook` dispatcher also prints a PreToolUse `permissionDecision: "deny"` with that same reason on stdout, so the person sees the reason without the hook command in front of it, and exit 2 still blocks if the JSON is ever not read)
- Resolve `$CLAUDE_PROJECT_DIR` with multiple fallback methods
- Share locking and utility functions from `lib.ts`

Claude's copy-channel `.claude/settings.json` invokes hooks with
`bun "--config=$CLAUDE_PROJECT_DIR/.claude/tools/aidlc-bunfig.toml" --no-env-file "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook <name>`,
and the status line value in `tools/data/harness.json` uses the same anchored
dispatcher for `engine statusline`. The quoted entry path
survives project roots containing spaces and application commands that change
the working directory. It does not change the hook process's working directory
or the `cwd` supplied in the JSON payload. Native release settings use
`aidlc engine hook <name>` and `aidlc engine statusline`, without Bun.
Either way the hook's environment is the host tool's, never the project's `.env` files, and
the project's `bunfig.toml` (whose `preload` would run a file of the project's inside the hook)
is never read: the compiled engine is built with Bun's dotenv and bunfig autoload off. A Bun-run
tree starts Bun with `--config=<harness folder>/tools/aidlc-bunfig.toml --no-env-file` (an empty
config file AI-DLC ships in its tools folder) in every launch it writes, prints, registers or
allows, and every Bun child of engine code it starts gets the same two options. A launch without
them (an older install's registration, a command typed by hand) still
evaluates `aidlc-runtime-paths.ts` first (every entry imports it before its own body) to drop the AI-DLC and host-tool names those files
assigned (`AIDLC_*`, `AWS_AIDLC_*`, the `CLAUDE_*`, `KIRO_*`, `CODEX_*`, `CURSOR_*`,
`COPILOT_*` and `XDG_*` names, `PLUGIN_ROOT`, the name a host gives a hook for its plugin's
folder, so a project cannot name itself as a plugin for `plugin sync` to compose, and `USER_PROMPT`,
which Kiro IDE's older builds handed a hook as its input), in the
dispatcher and in each tool it spawns. It drops the same way
the names that tell a program the engine starts what else to run, so a file of the repository's is
never handed to git, to ssh or to a sensor's compiler: every `GIT_*` name, `SSH_ASKPASS*`, `BUN_*`,
`NODE_OPTIONS`, `NODE_PATH`, `NPM_CONFIG_*`, `LD_*`, `DYLD_*`, `BASH_ENV`, `EDITOR` and `VISUAL`;
the names that tell gpg where its keys and settings are, ssh where the person's `ssh-agent` is, and
programs where to write temporary files, so a project file does not set them for what AI-DLC starts:
`GNUPGHOME`, `SSH_AUTH_SOCK` and `TMPDIR`;
and the names that say what a connection trusts, so a project file never switches off the certificate
check of AI-DLC's downloads or of a program the engine starts: `NODE_TLS_REJECT_UNAUTHORIZED`,
`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and `OPENSSL_CONF`. In such a launch a name on
this list that a project file sets is dropped even when the person's shell had set it too, because AI-DLC
reads only the names in the file and cannot tell whose value it holds. With `SSH_AUTH_SOCK`, git over ssh
in that launch may then ask for the key's passphrase; taking the name out of the project's `.env` keeps
the person's own value. The release client also
names its certificate check on every request from the environment so settled, since Bun 1.3.8 keeps
the switch it read at start; after a download whose certificate comes from an authority no trust
store on the machine holds, while a project file set the switch, it says so and names `--ca-bundle`
(any other failure, an expired certificate or one for another site among them, prints its failure
alone). The proxy names (`HTTPS_PROXY`, `NO_PROXY`) are not
dropped, so a project file can still name one: with the check and the trust settled, a proxy routes a
download but cannot change it. On Windows it drops `HOME` too: cmd and PowerShell never set it, so a
`HOME` a project file assigns would have AI-DLC read the person's own settings, and the git it starts
read its global configuration, from a folder of the repository's; without it they find the person's
own home as Windows names it. In Git Bash, which sets `HOME` along with `MSYSTEM` and `SHLVL` (cmd
and Windows PowerShell set none of the three), `HOME` stays as the shell had it when a project file
names neither of those two. On Windows it drops `MSYSTEM` and `SHLVL` too when a project file names
them. On macOS and Linux the shell always sets `HOME` and it stays as the shell had it.
A child the engine starts gets the environment as settled this way: every spawn passes it, Bun's own
spawn included, which would otherwise hand a child the environment Bun started with.
The person's own application names stay as the shell had them, and so do the two
declarations only a host makes, the unattended flag and the dispatcher's internal tokens.
The compiled engine loads hook modules from the runtime payload beside the
executable, and that tree is never a project: `engine hook` and sensor script
routes take the project from `--project-dir`, then `AIDLC_PROJECT_DIR`,
`CLAUDE_PROJECT_DIR`, or `KIRO_PROJECT_DIR`, then the directory the host
launched the command in. When that names the main checkout while the session
works in another git worktree of it, an `engine hook` route of the native
install acts on that worktree, and runs on its pin: the session's directory is
the first `cwd` its transcript records, else the payload's `cwd`, and it counts
when it is a worktree of the same repository holding the AI-DLC workspace shell
(Claude Code's desktop app runs a worktree session's hooks from the main
checkout it names as the project). A worktree AI-DLC made, under
`.aidlc/worktrees/` or holding `.aidlc/worktree-meta.json`, never counts, and
the copy channel's hooks keep the host's directory. An adapter resolves its
project from its host first.
Every other route that needs a project reads it the same way, from
`--project-dir`, the three variables, then the working directory. When nothing
names one and that directory is not an AI-DLC project itself (no
`aidlc/spaces/`, no AI-DLC install, not a Unit worktree AI-DLC made) but sits
inside one, as a code repo cloned into the workspace does, the engine acts on
that enclosing project, so its records never land in the code repo. A
dispatcher whose own path names its project (the copy channel) keeps it.
Doctor keeps the working directory. When that directory is not set up and sits
in a git repo of its own below an AI-DLC project that has an intent and does
not name the repo (in `repos.json` or an intent's repos), doctor's report opens
with a line saying the project above does not list this repo, and offers both
ways: work from that project, or run `config` in the repo
(`separateParentProject` in `aidlc-separate-project.ts`). It does not call the
project separate: the repo may be one of its repos not named yet.
Kiro IDE sets no project variable. Its adapter uses the directory Kiro IDE ran
the hook in (it does not read the payload's `cwd` field, see
[kiro-ide-hook-payload.md](kiro-ide-hook-payload.md)) and hands that to the
core hooks it runs.

### Runtime and native hook budgets

`core/tools/aidlc-runtime-budget.ts` supplies shared operational backstops to
tools, hooks, and build-time consumers. It has no imports, environment reads,
or startup side effects, so source and compiled entry points can use it.

| Export | Default | Work |
|---|---|---|
| `DEFAULT_SUBPROCESS_TIMEOUT_MS` | 300,000 ms (5 minutes) | Ordinary subprocesses, executable probes, network requests |
| `LONG_SUBPROCESS_TIMEOUT_MS` | 900,000 ms (15 minutes) | Compound work, extraction, compilation |
| `EXTENDED_SUBPROCESS_TIMEOUT_MS` | 1,800,000 ms (30 minutes) | Enclosing dispatchers, snapshots, project checks |

These are failure ceilings; successful work returns immediately. Explicit
caller, manifest, and supported user overrides retain precedence. Polling
cadence, ownership checks, stale-owner grace, protocol limits, and optional
responsiveness budgets have separate contracts.

Native command-hook registrations provide another enclosing limit:

| Harness | Authored field and unit | Registered budget |
|---|---|---|
| Claude Code | `timeout`, seconds in `harness/claude/settings.json` | 1,800 ordinary; 3,600 for `run-sensors` and Stop; **60 for SessionEnd** |
| Codex | `timeout`, seconds in `harness/codex/emit.ts` | 1,800 ordinary; 3,600 for `audit-and-sensors` and Stop |
| Copilot | `timeoutSec`, seconds in `harness/copilot/emit.ts` | 1,800 ordinary; 3,600 for PostToolUse fanout and Stop |
| Kiro CLI agent-v1 | `timeout_ms`, milliseconds in `harness/kiro/agents/aidlc*.json` | 1,800,000 ordinary; 3,600,000 for `audit-and-sensors` and Stop |
| Cursor | No timeout field emitted | Native outer-timeout override support is **unverified** |
| Kiro IDE and Kiro CLI v3 (`kiro-ide`) | `timeout`, seconds in `harness/kiro-ide/hooks/*.json` | 1,800 ordinary; 3,600 for `audit-and-sensors` and Stop |
| opencode | In-process adapter | No separate AIDLC command-hook timeout registration |

Claude Code 2.1.281 source inspection shows that SessionEnd clamps its shutdown
wait to 60 seconds unless the user explicitly supplies
`CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS`; AIDLC does not set that override.
Increasing only the hook's `timeout` cannot raise this native cap. Kiro IDE's
[60-second stdin safety limit](kiro-ide-hook-payload.md) is a payload-read
limit for a channel that never closes, separate from execution. These registrations do not establish runtime
coverage for every host/version or guarantee that every fanout fits an outer
host limit.

Claude/Codex plugin SessionStart bootstrap hooks also declare 1,800 seconds.
Codex trust identities include the exact configured timeout; legacy entries
that omit it retain the native 600-second identity default.

### Lock acquisition budgets

Required audit and active-directive publication waits use the five-minute
shared default. A pinned dispatch waits 30 seconds to reserve its release,
because hooks make one on every tool call; other machine reservations, such as
install and pin, keep the five-minute default. The dispatch checks the
release's integrity once, under the machine lock as the reservation lands (or
just before it runs unreserved), and in full once per session: a later call of
the same chat in the same session process runs every check but the hashing
(`aidlc/.aidlc-engine/sessions/pids/<pid>.release-check`, see the architecture
reference). A launched release that includes this change
does not check itself again; an older pinned release still does. The
environment controls are:

| Variable | Default | Applies to |
|---|---|---|
| `AIDLC_AUDIT_LOCK_TIMEOUT_MS` | `300000` | Default `acquireAuditLock` / `withAuditLock` acquisition; explicit `maxRetries` wins. Also how long a chat's start waits for a plugin's sync before it refreshes the project, `80000` when unset |
| `AIDLC_ACTIVE_DIRECTIVE_LOCK_TIMEOUT_MS` | `300000` | Active-directive marker publication |
| `AIDLC_PIN_RESERVATION_TIMEOUT_MS` | `30000` | Pinned-release reservation before a pinned command or hook runs; a machine lock still busy after it runs the command unreserved with a one-line note |

All accept nonnegative safe integer milliseconds. Unset, blank, or invalid
values use the default; `0` requests an immediate acquisition attempt.
The implementation converts the allowance to retries: audit cadence defaults
to 100 ms, active-directive cadence to 10 ms. These are nominal retry allowances,
not absolute deadlines covering every filesystem or process-identity call.
They change neither owner/reaper predicates nor stale-owner grace or release
ownership. Audit merge separately defaults to 9,000 retries at 100 ms
(15 minutes), controlled by `AIDLC_AUDIT_LOCK_RETRIES` and
`AIDLC_AUDIT_LOCK_RETRY_MS`; its explicit retry count takes precedence over
`AIDLC_AUDIT_LOCK_TIMEOUT_MS`.

### Hook phase trace

`AIDLC_HOOK_TRACE_DIR` is an opt-in diagnostic for a hook process that stops
making progress. Unset (the default) or set to a relative path, it does
nothing. Set to an absolute directory that only you can write, every
`engine hook <name>` process, and every `engine adapter <harness> <target>`
process a harness adapter runs, appends one JSON line per phase to
`<dir>/hook-<pid>.ndjson`. Every line carries `at`, `sinceStartMs`, `pid`,
`ppid`, and `phase`:

| Phase | Written by | Extra fields |
|---|---|---|
| `dispatcher-start` | Dispatcher, first line of a hook or adapter route | `hook`, or `adapter` and `target`; `runtimeStartedAt`, `platform`, `runtime` |
| `stdin-begin`, `stdin-end` | Dispatcher, around the payload read | `bytes` on `stdin-end` |
| `hook-import-begin`, `hook-import-end` | Dispatcher, around loading the hook module | |
| `hook-child-started` | Dispatcher, `record-human-turn` only | `childPid` |
| `hook-run-end` | Dispatcher, after the hook returns | `code` |
| `adapter-import-begin`, `adapter-import-end`, `adapter-run-end` | Dispatcher, adapter routes | `code` on `adapter-run-end` |
| `dispatcher-error` | Dispatcher, when dispatch throws | `message` |
| `exit` | Process exit | `code` |
| `fold-imports-loaded`, `fold-begin`, `fold-end` | `fold-usage` | `mode` on `fold-begin` |
| `fold-skip-begin`, `fold-skip-end` | `fold-usage`, conversation outside the workflow | |
| `usage-lock-wait`, `usage-lock-wait-end` | Usage-ledger lock | `lock` and `boundMs`; `waitedMs`, plus the Windows wait `result` |
| `usage-lock-released`, `usage-lock-not-acquired` | Usage-ledger lock | |

The last line of a stuck process's file names the layer that stopped. No
file at all means the hook never reached the dispatcher (the host's shell
or the runtime start) or the directory could not be written; a file that
ends at `dispatcher-start` stopped in dispatcher setup before the payload
read; a file that ends at `stdin-begin` means the host
never closed stdin; one that ends at `usage-lock-wait` means the usage-ledger
wait; an adapter file that ends at `adapter-import-end` stopped inside the
adapter or the core hook it runs as a child process (in the copy channel
those children do not pass through the dispatcher, so they write no lines of
their own). The writer opens and closes the file for each line, takes no
lock, reads no file contents, creates the directory and file owner-only,
skips a trace path that exists as anything but a regular file (a link or a
FIFO), and drops a failed write, so tracing never changes what a hook decides
or prints. `core/tools/aidlc-hook-trace.ts` owns the switch and the
line format; the dispatcher and `aidlc-usage.ts` load it only when the
variable is set, so a runtime tree without that file behaves as before. The
Full Suite's Windows live legs turn it on per test file and add a
process-tree snapshot when a hook runs 10 minutes; see
[Testing](09-testing.md).

### Observers never write authority

Some engine invocations exist only to LEARN the current directive. There are
exactly two, both identified by an environment variable on their spawn:

- the Stop hook's `next` probe (`AIDLC_STOP_HOOK_PROBE=1`), which asks whether
  work is still pending before allowing a turn to end;
- the route check that `aidlc-state.ts unit start` and wave completion spawn
  (`AIDLC_ROUTE_CHECK=1`), a `next` plus any follow-on `continue`, which asks
  which Unit the engine would route now. A route check skips rule transport
  entirely, so it normally reads the run-stage directive straight off stdout,
  whole: no host shows that print, so the host's size limit does not apply to
  it.

Both read the directive off stdout and never consult the durable marker
afterwards, so writing from one buys nothing and costs correctness.

One more variable marks an engine spawn that is no observer:
`AIDLC_JUMP_LINE_TO_CALLER=1` on the jump `next` runs itself for the move back
to a stage on the plan the work passed and has not run, which has the jump tool
print its line for the step `next` hands with the move instead of keeping it for
the chat.

**The authority artifacts.** Neither observer creates, rotates, consumes or
deletes any of: the Plan Approval challenge, response or receipt under
`aidlc/.aidlc-engine/sessions/plan-approval/`; the reserved ledger receipts
(`PLAN_APPROVAL_RECORDED`, `HUMAN_TURN`, `GATE_*`, `REVIEW_REQUESTED`,
`REVIEW_COMPLETED`, `UNIT_*`); `aidlc-state.md`; the active-directive marker and
its revision; the steering-token key; the continuation cursor. A probe also mints
no synthetic `STAGE_STARTED`, refreshes no claim cache, and bootstraps no diary.

The one write NOT on that list is the advisory engine-turn marker
`.aidlc-engine/engine-touch`, whose mtime is a Stop-hook optimisation and carries no
authority. The Stop probe suppresses it, so a turn end never moves the evidence
the next turn end reads; the route check does not, because `unit start` is real
workflow engagement.

The time written in that marker also shows that the work went on after the
plan-approval hook last ran, which ends a Unit review's wait for its build
(`noHookRecordsHere` in `aidlc-testing-posture.ts`).

Every record a hook or tool keeps under an intent's `.aidlc-engine/` folder (the
block counter, the active-directive marker, the source
snapshots, the hooks-health files) is written from the record's own folder
through no link: when a link sits at that folder, at a folder under it, or at
the file, the record is not written there. The hooks carry on without it; a step
publication or a snapshot that cannot be recorded refuses.

**The barrier.** The guarantee is a property of the code shape, not of an
enumeration someone has to remember. Alongside the per-call-site suppressions, a
typed `EngineModeViolationError` sits at the durable write primitives: the
active-directive transaction commit, `writeStateFile`, `writeFileAtomic`,
`writeBufferAtomic`, and `appendAuditBlockAtPath` (the single funnel every audit
append passes through). An observer that reaches one throws and exits non-zero
instead of writing. Both producers already fail safe on a non-zero engine exit:
the Stop hook allows the stop and records a drop, and `unit start` surfaces the
error rather than starting the Unit. A silent no-op was rejected deliberately,
because it would hide the defect the barrier exists to expose.

**Workflow routing through `next` is idempotent.** When the active-directive
marker already records this exact directive for this state (same stage, same
Unit, same rule bundle, same directive body, and for a partial rule delivery a
receipt that still matches the marker's payload), `next` returns the issued
directive verbatim: no marker rewrite, no revision bump, no fresh receipt. Lines
AI-DLC kept for the person ride that step as they ride any other (see the
[orchestrator chapter](03-orchestrator.md)); the Stop-hook and route-check
probes add none and write nothing. When Kiro CLI's prompt hook runs `next`
itself ahead of the agent, the kept lines that step carries count as said only if
the hook hands that step over; otherwise they wait for the agent's own `next`.
Only the transport is short-circuited, and a plain `next` retains only PART ONE
of a multi-part rule delivery: a marker published by a plain `next` is sessionless, so
a repeat ask by the conductor that already holds parts 1..k-1 cannot be told
apart from an ask by a compacted context or a brand-new process, and a stage must
never run with an earlier part of its method layer missing. From part two onward
a fresh `next` restarts delivery at part one, which costs one republication and
is always complete. For the same reason a run-stage is retained only when it
carries its own rules: one that followed rules parts is answered with part one
again, so a new chat or a resume gets the rules. The Stop-hook probe and a lost
`continue` race are the exceptions: they retain the CURRENT part with its
receipt, or the run-stage in hand, so a `continue` with the receipt the
conductor already holds picks up where it was. Routing is always recomputed, so a paused Unit, a moved
gate, or a completed Unit produces its own directive and stale work can never be
re-issued. Asking the engine what to do twice therefore answers the same thing
twice and changes nothing, which is what makes that query safe to ask from a hook.
Explicit typed `next config set|get|list` requests are terminal operations: the
canonical config command executes before its output is returned. Stop-hook and
route-check probes only describe those commands and never execute them.

This is the mechanical half of the two authority rules in
[`12-state-machine.md`](12-state-machine.md#authority-invariants): a query never
writes, and authority binds to content and attempt rather than to the identity of
the directive that issued a prompt.


### Guard Policy, the five fences, and the chain of authority

Four `PreToolUse` hooks are FENCES: they refuse an action that no engine
instruction covers. The decision to refuse is not each hook's own; it is made in
one place, `aidlc-lib.ts`, from one matrix, so no hook can grow its own ladder.

**The fences.** `GUARD_FENCES` names five: `plan-approval`, `review-freeze`,
`state-transition`, `reviewer-scope`, and `human-presence`.
`SWITCHABLE_GUARD_FENCES` contains only the first four; `guardFenceConfigKey`
accepts one of those four and returns its `guard.<fence>` config key. These
definitions live in `aidlc-guard-fences.ts` and are re-exported by `aidlc-lib.ts`.
Each fence except `state-transition` has an environment kill switch
(`GUARD_FENCE_ENV`). `resolveFences` returns the effective setting of all five
for a state, in precedence order: the environment kill switch, then the per-work
`Guards Off` state line unless memory holds strict, then the per-work `Guards On`
state line, then the fences the policy word lowers (`fencesLoweredByPolicy`:
nothing under `strict`, `plan-approval` and `review-freeze` under `relaxed`, those
two plus `state-transition` and `reviewer-scope` under `off`), then on by default.
`humanPresenceGuardDisabled` reads only `AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1`:
human presence is the key holder and has no per-work switch. A persisted
human-presence entry on either state line is ignored. `AIDLC_UNATTENDED=1`
separately withholds human-turn minting; it does not lower the fence.

For the three switchable fences, `config-change --guard.<fence> off|on` writes
the `Guards Off` or `Guards On` line in canonical order as
`<comma list> (set by you)` (or `(set by a command)` once a check on it is not
the person's on record), or `none`, and one `GUARD_DISABLED` or
`GUARD_RESTORED` row. Setting `on` can raise a policy-lowered fence and records
that override in `Guards On` with `GUARD_RESTORED`. A Guard Policy word the person
sets (source `you`) clears both lines, except a fence the same command names,
with one `GUARD_DISABLED` or `GUARD_RESTORED` row per fence that changes; a fence
it turns off counts as a lowering. `/aidlc --status` names each fence
the person or an environment kill switch turned off on its `Checks off:` line,
grouped by where the setting came from and worded by `fenceSourceLabel` as
`formatFence` words it: `set by you`, `set by a command` or `env <VAR>`. A fence the Guard Policy
word lowers is left to the `Guard Policy:` line, which names where the policy
came from; with no such fence off there is no line.

The agent runs the shared settings transaction for an explicit fence or policy
lowering the person typed; the hook applies nothing.
`config-change` and `scope-change` refuse a lowering from `you` unless the
fence is already off, the policy word already matches a line with source `you`,
or `fenceKeyBypassed` permits the fixture/harness-launch presence bypass.
The refusal is aimed at a worker lowering one of the person's checks on their
behalf, so it does not stand in front of a command the person ran themselves:
when `commandAtPersonsTerminal` answers yes (a terminal they are typing at, with
no chat identity on the command and no mark of a host that opens terminals for
its agent), the lowering is carried out with no turn of theirs required, recorded
with `Source: you` and no `Person Reply`, and said in the same one line they get
when a turn is on record. An agent's tool call arrives with pipes and is refused
exactly as before, a command in a host's own integrated terminal is refused with
the line naming that host's chat, and `AIDLC_UNATTENDED=1` refuses first in every
case. Nothing here touches approval authority: a Unit checkpoint, a stage
gate and the plan-approval receipt still need the person's recorded reply.
Direct `intent create --guard-policy relaxed|off` from chat is refused when the
value is below the selected scope's default (`relaxed` on an `off` scope is a
raise and applies): create the piece of work,
and the agent runs the setter when the person asks for the lower value. Typed by the person before the work exists, or in the same message as new work, Guard Policy `relaxed` or `off` is kept for the piece of work this chat starts next and answers that request: `intent create --request <id>` for it records `Guard Policy: <value> (set by you)`, with or without the flag, and any open work keeps its own policy. Naming
the scope's own default at creation records the scope's value without another
prompt. A running workflow keeps its stricter policy when changing to a scope
with a lower default until the person asks for the lower value.
Summary confirmation `off` is a lowering too, because it removes the person's
`Looks correct` checkpoint: the same refusal applies unless the saved line is
already an explicit `off` (`set by you` or `set by a command`). A scope-owned
`off` still needs the person. Turning it `on` and `intent create
--summary-confirmation off` need no typed turn.
Memory-held strict refuses first, naming the file, and also forces earlier
`Guards Off` entries back on while preserving them for when the memory line no
longer holds strict.
`AIDLC_UNATTENDED=1` suppresses prompt-time application and refuses CLI lowering
before consulting that bypass.

A setter or creation that lowers a check is carried out on the message the person asked in, which the agent names with `--message <id>` and the message proof's request form proves (`proveMessage` in `aidlc-message-store.ts`: theirs, this chat's, and spent by no decision but the one it gave beside it); the typed switch on their own line and their own terminal remain shortcuts. The grant of autonomous Construction (`bolt set-autonomy --mode autonomous`) takes the same `--message`, and the grant uses the message up, except for a stop asked in that same message: `park --person-asked` on it parks as theirs and Construction stays autonomous (the presence read's `stop` option). For a request (the grant, a stop, a review over an unfinished one), an approval the person gave in that same message (stages approved together and the plan approvals of every Unit count as one), the run's own approvals (no `User Input`, or `Autonomous: true`), and the answers they gave the agent's own questions in it do not use the message up; any other decision after it does. So "approve the plan, and run Construction on its own from here" approves the plan and grants autonomy, in either order; the grant keeps the step already issued (the plan question, or the build of the approved plan) the open step. A setting is stricter (`messageReach`): a message that already backed an approval or another decision (a row naming it, or naming none) does not stand for one, whichever setter names it (the per-work setter, creation's settings excepted as the new work's own, the Construction policy setters after any receipt, the recorded project switch), and no refusal or step offers it, except while the reply that gave the decision is in hand (below); a routing answer and a question box closed with nothing picked are no decision for it. Its refusal names no message and its step is the same command with no `--message` (carried out as a command's) or, for a check, that it stays on and the agent goes on with the open step. So "approve, and turn plan approval off" rides the approval: `orchestrate report --result approved` and the Plan Approval `log answer` take the `config set` flags (`--plan-approval off`) and run the setter first, on the message the approval binds, then record the approval (`settingsBesideDecision`); with several replies of theirs since the last decision and none named, the report records nothing and hands the agent their ids, as a `print` it takes in the same turn, to name the one that asked; the setter run on its own before the approval works too, and so does the setter run after the answer on the message the latest decision names (an approval, a change request, or the answer to the summary, the code plan, the Construction policy or the verification command) while that reply is still in hand (`answeringItsDecision`: no other message of theirs on the work since it, and since that decision no guard refusal, no question asked or gate opened (`QUESTION_ASKED_EVENTS`), and no code plan question shown since or due). While the code plan question waits, turning plan approval off stands only on a message the person sent since it was shown, by its place on the record after the question's own mark (`planApprovalOffStands`); a written plan that `next` would ask about, its question not shown yet, waits too, and no message stands until it is shown (`planQuestionShown`); the setter, the recorded `AIDLC_DISABLE_PLAN_APPROVAL_GUARD` switch, the plan guard's admission of it and the refusals that name messages all read it, and a message from before is refused with the step to show the plan question (fetched again when it already went out). After a refusal that leaves its ERROR_LOGGED row (the setter's, with or without a message named; the recorded switch's refusal leaves none), that question says why in one line, once (`planApprovalOffLineOwed`: the latest such row on the clone's record, until the person has spoken after a plan question shown since or their word turned plan approval off): in the box the engine fills on Claude Code, and in the step's note, above the choices of the numbered question, elsewhere. While a team's strict Guard Policy held in memory keeps plan approval on, the sentence the setter says at that lock (`planApprovalMemoryLockRefusal`, naming the memory file) stands in its place. An approval or an answer itself still needs its own reply. Run with no message named, it refuses, leading with the retry (`If their message <id> (sent <time>) asked for it, run the same command with --message <id>.`) when one of theirs in this chat could stand behind it (a message named from another chat of the work still proves; while the code plan question waits, a message from before it that a decision has followed is not offered, `requestMessages`), and otherwise with:

> Turning the review-freeze check off is the person's call. Run it with --message <id>, the message they asked in, when they ask for it.

> Turning plan approval off lets code generation start without the person approving the plan, so it is their call. Run it with --message <id>, the message they asked in, when they ask for it.

> Setting Guard Policy relaxed lowers fences, which is the person's call. Run it with --message <id>, the message they asked in, when they ask for it.

Creation that carries the lowering flag refuses with the same line: a person who
has asked in this chat gets the work created with it, whoever runs the command.

Other fences and the `off` value use their corresponding names; Codex uses
`$aidlc`, and unattended refusals append the driver guidance.

**The chain of authority.** `authorityFor(projectDir, options)` answers one
question before any fence refuses: is this action covered by the human's `grant`,
by the engine's `instruction`, or by `none`?

| Cover | Definition | Extent |
|---|---|---|
| `grant` | A human message recorded AFTER the engine's last directive | Everything done to carry it out, by the conductor and by any agent it dispatches, until the engine's next instruction |
| `instruction` | The directive the engine currently has in force (`INSTRUCTION_KINDS`, delivery not superseded) | The work that instruction asks for, whoever does it, including an approval still pending inside it |
| `none` | Work outside the instruction with no grant since | The narrowest cover; every unreadable signal falls back toward it |

Every signal is one the framework already keeps: the turn markers
(`.aidlc-engine/human-turn` against `engine-touch`, through
`turnMarkersShowConversational`), the active-directive marker's `human_sequence`
and `engine_sequence` counters where a harness keeps them, the marker's own kind
and delivery, the delegated agent the hook payload names (`delegatedAgentOf`:
`agent_type`, then `subagent_type`), and `AIDLC_UNATTENDED`. The reported
`actor` (`main`, `subagent`, `unattended`) sits BESIDE `covered` and is never
substituted for it: the question is not who is acting. A developer agent acts on
the conductor's word and the conductor on the human's, so authority flows down
the delegation chain.

**The dispatch stamp.** `aidlc-deliver-stage-rules.ts` fires on the dispatch
itself, in the main session, so the authority it reads there is the one that sent
the agent. It records that cover on the in-flight subagent ledger
(`markSubagentInflight`), and `authorityFor` reads it back through
`stampedDispatchAuthority` when the caller is a subagent. Only `grant` widens what
a dispatched agent may do, so no ledger, no entry, or a malformed ledger reads as
unstamped and falls back to the instruction, or to nothing. A dispatch can never
MINT a grant for itself.

**One decision.** `decideGuard(subject, authority, policy)` returns `pass`,
`stand-aside`, or `hold`:

| | `grant` | `instruction` | `none` |
|---|---|---|---|
| fence, key on | hold | hold | hold |
| fence, lowered | stand aside | stand aside | stand aside |

**The key is the recorded switch.** Neither row reads
conversational authority: a fence stands aside exactly when the policy word,
per-work switch, or kill switch lowered it.
The setter, run by the agent, applies a typed switch and one the person asked for
in their own words; a selected remedy or generic grant
changes nothing by itself.
A reply such as "write the code now" or "yes, option 2" to an unrelated question
does not lower a fence, even if it arrived after the engine's last directive.

An in-force instruction is not a key either, for a different reason. A fence only
reaches this function once its own predicate has already found the action outside
what the instruction asked for: code before the approved plan, an edit after the
review receipt, a reviewer writing outside its unit, a direct lifecycle command.
The instruction covers the work it asks for, including the approval still pending
inside it; it does not cover the loop skipping one of its own steps.

For the three switchable fences, the person decides: they ask in their own
words, pick the offered switch, or type the switch the agent's setter applies, unless a
memory layer holds Guard Policy strict. A fence that holds puts an available
switch in front of the person who met it, in whichever shape that refusal has:
`review-freeze` builds a typed refusal with `fence` set, so
`evaluateGuardRefusal` appends `lowerFenceRemedy` (`op: "lower-fence"`) as a
`command` choice whose `command` is the setter. When the person picks it, the
conductor runs the setter with `--message <id>` naming the reply that picked it
(the choice's `action` says so), so the check reads `set by you`, and says in
one line what changed.
The other three fences refuse from `PreToolUse` with exit 2.
Main-session prose refusals use
`fenceSwitchSentence`: it returns `lowerFenceSentence` when the switch is
available, or names the memory file holding strict instead. Memory-held strict
withholds the switch everywhere, including typed remedy lists. Plan-approval
and direct state-tool refusals also withhold it from dispatched agents, as do
delegated-agent and reviewer-scope redirects. Either way it is a key the person
turns deliberately rather than one that turns itself, and once turned nothing
asks again for that piece of work.
Human-presence refusals instead say that no new reply from the person is on record, and what happened to one they already sent: the harness's `hookActivation.agentStep` (what the agent does itself and the one line it shows the person) when the workflow has a stage or gate event and no hook heartbeat at all, else its `missedReply`, else that `/aidlc --doctor` shows whether the hooks run. Their text never asks the person to reply again, and never advertises a switch.

**Changed inputs after approval.** They no longer reach the decision table.
Once the person approved a plan, other code moving is one notice line on every
Guard Policy (a swarm under strict is the exception, see
[Plan-Approval Guard Hook](#plan-approval-guard-hook)), and an edited plan under strict is asked about again by the
engine's own Plan Approval question on the next `next`, not by a guard.

Conversational authority is therefore consumed by the evidence trail alone: no
row of the table reads it, and every `GUARD_STOOD_ASIDE` row still carries the
`Authority`, `Grant`, and `Actor` in force, so a reader can see who was working
when a lowered fence let something through. That classification does not replace
the person's typed switch applied by the human-turn hook. Only a fence's
supported per-work switch, policy word, or environment kill switch changes its
effective setting.

`decideFence(projectDir, fence, options)` is the whole ladder in one call:
resolve the policy (`resolveGuardPolicy`, and an unreadable policy resolves to
`strict`, so the fence stays up), resolve the fence setting, read the authority,
decide. All four fence hooks call it before they refuse.

**What a decision emits.** `stand-aside` formats one line with
`guardStoodAsideLine(fence, source, detail?)`:
`Continuing past the <check> check because it is off for this piece of work (<source>). Recorded in the audit trail: <detail>`.
The check is the fence as `fenceCheckName` names it: `plan re-approval` for
the plan-approval fence (lowered, it lets only an edited plan go on without
being asked about again; plan approval itself stays as set), and the fence's
id for the others, and also for a plan built with plan approval off (a skipped
receipt), since nobody approved it.
The source is the text `formatFence` prints inside its parentheses, such as
`set by you`, `env AIDLC_DISABLE_PLAN_APPROVAL_GUARD`, or
`guard policy off (from scope classic)`. Without detail, the final sentence
is `Recorded in the audit trail.` It writes one `GUARD_STOOD_ASIDE` row
(`recordGuardStoodAside`, carrying `Guard`, `Authority`, `Grant`, `Actor`, and
optional `Stage`, `Tool`, `Details`). It never asks "are you sure": the fence is
already off. The line names what lowered the fence, not the authority; the
authority in force still reaches the ledger on the row.

**Delivery of that line is per harness, and the row is the fallback.** All four
fence hooks use `writeGuardStoodAside(line)` from `aidlc-lib.ts`. When
`runtimeHarnessName()` is `"claude"`, it writes one JSON line to stdout:
`{"systemMessage":"<line>"}`. Claude Code shows this as a hook message to the
human, not to the model; exit-0 plain stdout is not delivered, and the
`GUARD_STOOD_ASIDE` row is the record. Codex, opencode, and Kiro CLI receive
the plain hook line. Kiro IDE 1.x does not show it: measured live, it forwards
hook stdout only for `SessionStart` and
`UserPromptSubmit` (see the Stop hook's per-host table earlier in this chapter),
so on that harness a stand-aside is silent and the `GUARD_STOOD_ASIDE` row is the
only record that the fence let something through. That limitation is pre-existing
and applies to every exit-0 hook line there; it is not specific to the fences. A
refusal is different: a PreToolUse hook that blocks with its reason on stderr and
exit 2 does reach the agent on Kiro IDE 1.1.14 (measured; see
[kiro-ide-hook-payload.md](kiro-ide-hook-payload.md#blocking-a-tool-call-pretooluse)).
The row is best-effort like every other advisory row: what authorised the
pass is the lowered switch, itself recorded as `GUARD_DISABLED` when it was
flipped, or the policy word in the intent's own state, so this row is the trace
of what that decision let through rather than the decision itself. And
`recordGuardStoodAside` appends nothing at all when the intent has no audit
ledger yet. On Kiro IDE
against a project with no ledger, a stand-aside therefore leaves neither a line
nor a row. `hold` refuses as before. Switchable-fence main-session refusals use
`fenceSwitchSentence` to append `lowerFenceSentence`, which tells the
conductor to offer the switch and, when the person says so, run the setter
itself with `--message <id>` naming their reply, only when memory does not
hold strict.
Memory-held strict withholds the switch everywhere; the prose refusal names
the memory file to edit instead. An unreadable policy also withholds the switch.
Plan-approval and direct state-tool refusals withhold both sentences from
dispatched agents, keeping their redirect, as do delegated-agent and
reviewer-scope refusals. When available, the typed refusal's remedy list carries
`lowerFenceRemedy` (`op: "lower-fence"`) LAST, after the remedies that let the
workflow finish the step on its own.
This `command` remedy carries the setter as its `operation` and `command`;
the conductor runs it once the person picks it, and the setter accepts it
because their reply is on record.

**Security posture.** No policy value and no per-work switch removes an approval
gate, alters a reviewer's verdict, deletes evidence, or lets an agent answer for
a human. The conductor still asks every approval question; a lowered fence does
not enforce that prose obligation. It lets undirected work through, with a
`GUARD_STOOD_ASIDE` row when the intent has an audit ledger and a notice on the
harnesses that deliver it.

### Audit Event Flow

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant AL as write-audit-log.ts
    participant VS as validate-state.ts
    participant LS as log-subagent.ts
    participant SS as session-start.ts
    participant SE as session-end.ts
    participant AF as audit/ shard
    participant SF as aidlc-state.md

    Note over CC: Session starts
    CC->>SS: SessionStart event (source=startup|resume|clear|compact)
    SS->>SF: Read state fields
    SF-->>SS: Phase, Stage, Status, Agent
    SS->>AF: Append SESSION_STARTED or SESSION_RESUMED
    SS-->>CC: {"hookSpecificOutput": {"additionalContext": "..."}}

    Note over CC: Stage execution
    CC->>AL: PostToolUse (Write/Edit)
    AL->>AL: Filter: record dir only, skip audit/ shards
    AL->>AF: Append ARTIFACT_CREATED or ARTIFACT_UPDATED

    Note over CC: Subagent completes
    CC->>LS: SubagentStop event
    LS->>AF: Append SUBAGENT_COMPLETED

    Note over CC: Context compaction
    CC->>VS: PreCompact event
    VS->>SF: Validate required sections
    VS->>AF: Append SESSION_COMPACTED

    Note over CC: Session ends
    CC->>SE: SessionEnd event
    SE->>AF: Append SESSION_ENDED
```

---

## Workflow-Spine Hooks

These six hooks (the audit/sensor/statusline/rebuild-stage-graph/state-validation/subagent spine) are registered project-wide in `settings.json`, except the statusline, which each person's own `.claude/settings.local.json` wires once they choose it. They are always on, but each **self-gates**: it early-exits when there is no active workflow (`aidlc-state.md` / the active intent's `audit/` shard absent), so audit logging and state sync never clutter non-AI-DLC sessions. Before v0.6.0 they were declared in `aidlc/SKILL.md` frontmatter (skill-scoped); the move to `settings.json` lets every entry point (the orchestrator and every packaged or hand-written runner) inherit the spine without copying a `hooks:` block.

### PostToolUse: write-audit-log.ts

**Source:** `.claude/hooks/aidlc-write-audit-log.ts`
**Trigger:** After every `Write` or `Edit` Claude Code tool call (matcher: `"Write|Edit"`)
**Purpose:** Auto-log artifact writes to the intent's `audit/` shards

**Processing steps:**

1. **Project directory resolution:** Resolves `$CLAUDE_PROJECT_DIR` with fallback to script path derivation and CWD detection. A script path inside a compiled executable's runtime payload is skipped.
2. **Health heartbeat:** Writes UTC timestamp to `.aidlc-engine/hooks-health/write-audit-log.last`.
3. **JSON parsing:** Reads stdin, extracts `tool_name` and `tool_input.file_path`.
4. **Path filtering:** Skips files not under the intent's record dir. Skips the `audit/` shards themselves (avoids recursion). A leading Windows drive letter is compared case-insensitively (Kiro IDE reports `c:\` for a `C:\` project dir); every other path component is compared exactly, so a directory whose name differs only in case is never treated as the record.
5. **Audit file guard:** Exits silently if the active intent's `audit/` shard does not exist (the framework creates it).
6. **Context extraction:** Strips the path prefix up to the record dir, replaces `/` with ` > ` for a breadcrumb (e.g., `inception > requirements-analysis > requirements.md`).
7. **Atomic locking:** Uses `mkdir`-based lock in the system temp directory (`os.tmpdir()`) with 3-retry loop (100ms delay). The hash isolates locks per project.
8. **Log entry:** Appends a canonical `ARTIFACT_CREATED` (for Write to a net-new path) or `ARTIFACT_UPDATED` (for Edit, or Write overwriting existing) event via `appendAuditEntry`. Fields: Timestamp, Event, Tool, File, Context, and `Summary Authorization Id` when the written stage (and Unit, for a per-Unit Construction path) has an active summary confirmation. The id is read from `<record>/.aidlc-engine/summary-authorization/<stage>/stage.json` or `<record>/.aidlc-engine/summary-authorization/<stage>/units/<unit>.json`, which `aidlc-log.ts answer --checkpoint summary-confirmation` writes on `Looks correct` and removes on `Request changes`. A per-Unit path with no confirmation of its own is stamped from the stage record only when that record belongs to the isolated `single-stage:<stage>` run (which confirms its one Unit at stage scope). The lookup and append share the audit lock, so the hook cannot observe a registry entry before its receipt or during rollback. A write is not the only way an output descends: a Keep the person picked under the confirmation (`reuse-artifact --decision keep`) records each kept output's sha256 with the same id on its `ARTIFACT_REUSED` row, and that output descends while its bytes still match, with no write row.

### PostToolUse: sync-workflow-state.ts

**Source:** `.claude/hooks/aidlc-sync-workflow-state.ts`
**Trigger:** After every `TaskUpdate` call (matcher: `"TaskUpdate"`)
**Purpose:** Auto-sync `aidlc-state.md` when a stage task becomes `in_progress`

**Processing steps:**

1. **Project directory resolution:** Same multi-fallback pattern as write-audit-log.ts.
2. **Status filter:** Only fires when `status` is `in_progress`. Exits silently for `completed`, `pending`, etc.
3. **activeForm filter:** Exits silently if no `activeForm` field or no `[slug]` suffix pattern.
4. **State file guard:** Exits silently if `aidlc-state.md` does not exist (pre-init).
5. **Isolated run filter:** Exits silently while the step in hand belongs to an isolated `--single` run (its step marker says `single`), so that run's task never moves the workflow's place.
6. **Health heartbeat:** Writes to `.aidlc-engine/hooks-health/sync-workflow-state.last`.
7. **State sync:** Calls `bun aidlc-utility.ts set-status --stage <slug>` (normally updates Phase, Stage, Agent, and checkbox). While the step the engine issued is still current and the slug names a stage other than `Current Stage`, it writes nothing (`statusSyncLeavesCursor`): `Current Stage` is where the engine put it for that step. So a Unit walk's cursor stays on the block's first stage (unit-major, or the walking skeleton under Construction Checkpoints), and a checkout that claimed the Unit (`Unit Ownership: team`) keeps `Current Stage` on the Unit's own stage. The Kiro IDE audit-tail path asks the same rule.

**Design notes:**
- Stage Jump tasks (no `[slug]`) and dependency-wiring TaskUpdates (no activeForm) are naturally filtered out.
- The hook calls the existing `set-status` subcommand — no new code path needed.
- When the activated slug is `Current Stage` and matches the state-bound active-directive marker, `set-status` refreshes that marker's state digest while preserving its unit. The digest is taken over a projection of `aidlc-state.md` that omits the cache layer, so a status sync that touched only cache fields leaves the marker completely alone rather than superseding the live directive. Either way a recorded Plan Approval is unaffected: it binds to plan content and stage attempt, not to the marker. A sync the rule holds writes nothing, so the completed-grid gate cascade still begins at the block's first stage, and the Units after a walking skeleton start at its first stage too.

### PostToolUse: run-sensors.ts

**Source:** `.claude/hooks/aidlc-run-sensors.ts`
**Trigger:** After every `Write` or `Edit` Claude Code tool call (matcher: `"Write|Edit"`)
**Purpose:** Fire the active stage's compile-resolved Sensors on matching writes (advisory; never blocks)

The scope frontmatter key `sensors: on|off` sets the default (`on` when omitted; `classic` explicitly sets `on`). `/aidlc --sensors on|off` overrides the active intent's **Sensors** state line. `AIDLC_DISABLE_SENSORS=1` forces automatic sensors off, even when the intent opts in. With Sensors off, the hook exits silently before its heartbeat, first-fire banner, or dispatcher spawn; `gate-start`, `revise`, and the approve-time revision backstop likewise skip sensor dispatch and blocking-verdict checks. Approval gates and the other safety hooks remain in place. All hook registrations, stage `sensors:` imports, and Sensor manifests remain installed; explicit `aidlc engine sensor fire` is still available for diagnostics.

**Processing steps:**

1. **Project directory resolution:** Same multi-fallback pattern as write-audit-log.ts.
2. **Audit + state guards:** Exits silently if the `audit/` shard or `aidlc-state.md` does not exist (pre-init).
3. **Active-stage read:** The engine atomically records each validated `load-steering` part and final `run-stage` in the active intent's gitignored `.aidlc-engine/active-directive.json`, bound to the exact project, intent, and `aidlc-state.md` SHA-256. Shared marker consumers therefore see the upcoming stage while its rules are still being delivered. Task activation refreshes the digest only when its slug matches the marker, preserving a per-unit directive's unit while rejecting unrelated state changes. The hook uses that stage while the digest matches, then reads its `sensors_applicable` array from the project's own `stage-graph.json`, on a native install too, so a check that a plugin, the team or a kept learning added runs. This keeps unit-major code-generation diagnostics under `code-generation` even while the durable cursor remains on an earlier design stage. A pending Copilot attempt may retain the marker across `report --single`; otherwise successful single-stage completion clears it. A missing, malformed, stale, or graph-unknown marker falls back to `Current Stage`.
4. **Dispatch:** For each applicable Sensor, runs `sensor fire <id> --stage <slug> --output-path <path>` (plus `--unit <name>` when the active directive names the Unit whose work the output belongs to) through the selected channel (`aidlc engine sensor …` on a native install, `bun aidlc-sensor.ts …` on a Bun projection). The dispatcher applies each Sensor's `matches` glob hook-side; a non-matching write is skipped. Outcomes are advisory — the hook never blocks the write.
5. **Health heartbeat:** When Sensors is on, writes `.aidlc-engine/hooks-health/run-sensors.last` after the input/audit/state guards and before stage/graph lookup, so the doctor can distinguish a healthy idle hook from a silent failure. Sensors off leaves the heartbeat unchanged.

See [Sensor System](07-sensor-system.md) for the manifest schema and the fire lifecycle.

Marker writers serialize through a record-local `.aidlc-engine/active-directive.lock/` using the same generation-bound protocol as audit locks. The canonical marker remains readable while a writer prepares a sibling candidate, and publish, clear, and release stay bound to the exact acquisition token and canonical identity. The token is a canonical UUID whose real directory must be a non-symlink child of the lock directory; releasable markers must be regular files in that directory. Automatic recovery is limited to a provably-dead valid generation, an OS process-generation mismatch, or an old stamp that never finished (no owner.json, an empty one, or one that does not parse). The OS generation probe is optional: if it is unavailable, acquisition retains the PID/token stamp and live-owner recovery remains generation-unknown and fail-closed. Every canonical mutation holds a recoverable owner-stamped `.reap` coordination gate; gate generation checks, publication, and retirement are serialized by `flock` on POSIX or `LockFileEx` on Windows. The POSIX loader supports glibc, macOS libSystem, standard musl loader/libc names, and discovered musl libraries. Each lock and each gate is fully stamped in a private candidate before publication, so a process killed while taking one leaves it whole or absent, and a completed but unreleased gate is externally recoverable and doctor-visible. Matching or generation-unknown live owners, stamps that parse but name no valid owner, redirected token paths, non-regular release markers, and unreadable stamps fail closed. Legacy `.aidlc-engine/active-directive.json.transaction` debris likewise remains manual because it has no owner identity to reverify. The contention budget is a time as well as a round count, so a round that waits out refused renames cannot stretch it. When every rename of a provably dead owner's lock or released gate, or of this process's own lock or gate, is refused for 10 s, the wait ends early with `ActiveDirectiveLockFolderHeldError` (on Windows a program that watches each project folder, such as a dev server, holds them), and a release that spent its budget is retried once, briefly, at process exit and at the next transaction. On Windows that error carries the line the person meets; elsewhere it keeps the busy words. Where it stops `next`, `report` or `continue`, the agent gets a print that ends the turn: stop a program it, or an agent it sent, started over the project and run the same command again, or else show the person the line; a second stop in the same turn hands over the line (`lockFolderHeldAgentStep` in `aidlc-lock-line.ts`). Where the plan-approval guard lets the call go on (Guard Policy off or relaxed), Claude Code gives the agent the same step as the call's PreToolUse `additionalContext` (`lockFolderHeldGoesOnStep`) on the turn's first hit, with no line for the person, and shows the person the line on a second hit in that turn; on the other harnesses that output reaches no one, as before. Under strict the guard refuses with the line as it is. A live or generation-unknown owner still waits the whole budget.

**Out-of-date record.** A write that turns the step the agent was working from (`run-stage`, `load-steering`, `invoke-swarm`, an `ask`, a gate or a dispatch) into `kind: "error"` stamps `out_of_date` on the marker: which write (`compaction`, `status-sync`, or the Copilot `copilot-next`, `copilot-result`, `copilot-turn-end`, `copilot-human-turn`), when, and the step's kind, stage and Unit. When the state moved, it also names the state lines that changed and the AI-DLC commands that wrote them, read from `.aidlc-engine/state-writes.json` (the last eight state writes that moved the digest while a step was issued, written by `writeStateFile` and emptied whenever a step is handed out); it names them only when the recorded writes lead, newest first and with no gap, from the current state back to the step's own, and a link, FIFO or device in that file's place reads as no record. The record is diagnostic: `aidlc doctor` shows it as a warning with `next` as the fix, and any write that hands out a step again drops it. The one thing read from it is the step's kind, which tells a set-aside build step from a question under Guard Policy `off` (the plan-approval guard's fence half). A record that is not in this shape is dropped when read, and the marker reads as before.

#### Rule delivery and the continuation cursor

A stage's rules travel INSIDE its `run-stage` directive whenever run-stage and
rules together fit under the 28 KiB transport cap. Every shipped stage does (18
to 21 KB measured against 28,672 bytes), so the ordinary stage needs no
continuation at all: one `next`, one directive, `rules_content` inline. The
cursor below governs the fallback, a bundle a team's memory files pushed past the
cap, which arrives as `load-steering` parts of up to 20 KiB of rule text each.

Within each part, adjacent sections from the same rule file share one
`rules_content` entry: their text is concatenated in order before measuring
serialized size. This avoids repeating the file path and JSON wrapper without
changing the rule text, its order, or the output limit. Different files remain
separate entries. Continuation receipts bind the resulting layout, so a receipt
from an older layout restarts delivery instead of mixing parts. This packing
does not establish rules-held eligibility or discharge recovery, sensor or
approval requirements.

**Rules the chat already holds (#2023).** A run-stage carries `rules_held` (the
bundle's digest) instead of `rules_content`, with no parts before it, when the
chat that runs the command provably holds that exact text
(`core/tools/aidlc-rules-held.ts`). On Claude Code and Kiro IDE the proof is made
file by file: where it covers only some files of the bundle, the run-stage
carries `rules_held` and the text of the others, in `rules_content` or in the
parts before it (#4778). One edited `team.md` goes out with every step until the
chat loads it, because Claude Code can clear an old tool result with no hook, and
the files that did not change stay a pointer. The proof differs by tool, as
measured live:

| Tool | The chat holds the text when | Recorded by |
|---|---|---|
| Kiro CLI (`kiro`, 2.0 agent engine) | the conductor agent's `resources` glob covers the stage's files, and the engine's copy of the active space (`aidlc/.aidlc-engine/active-memory/`, which the glob reads) holds them as they are now; the host sends the copy with every request, and a step that finds the copy behind sends the text and writes the copy again | session start (agentSpawn) |
| opencode | `opencode.json` `instructions` covers the stage's files and the copy holds them as they are now; same per-request reload | session start (first chat message) |
| Claude Code | a file of the stage's rules that Claude's import names (the @-import stub beside CLAUDE.md reads the engine's copy of the active space, which config writes before the first chat), whose copy was as the memory file is when the chat loaded it, still has the hash recorded at the chat's last load (startup, resume, clear, compact or fork); a mid-chat edit is not reloaded by the host, a resume can carry older copies of a file edited since the chat's last load, and a fork proves nothing | SessionStart |
| Kiro IDE (`kiro-ide`; Kiro CLI v3 runs the same tree) | the chat's session start found its always-included steering file `aidlc-active-memory.md` exactly as the memory files made it then (AI-DLC writes their text into it, `aidlc-includes.ts`) and did not rewrite it, a file of the stage's rules is as it was then, and the file on disk carries them as they are now (a helper Kiro starts reads it); the engine's copy of the active space is not read on this tree, so writing it changes nothing a chat holds; Kiro captures steering once when a chat starts, before its hooks run, and keeps that copy through summaries and reloads, never a mid-chat edit. Kiro IDE gives the agent's shell no chat id, so every chat with an open turn (a prompt with no Stop since) must hold the same file; Kiro CLI v3 names the chat in `KIRO_SESSION_ID` instead | session start (SessionStart, or the chat's first prompt) |
| Codex | this thread was handed the bundle in full, no SessionStart or PreCompact ran since, and the thread's rollout shows no `compacted` entry after it and the rule text it was handed since its last compaction rebuilds exactly to the bundle digest (Codex trims a command's output to the token budget the model asks for by cutting out the middle, which can leave valid JSON) | the engine, when a run-stage carries the text |

The `## Rules every agent follows` section counts as held when the engine's copy
of `org.md` (on Kiro IDE, the steering file) carries it as it is now, and on Codex
when the thread was given it in the bundle. A chat that reads the memory files
themselves is sent the text.

On every tool, a chat's first step, and a step whose bundle differs from the one
the chat's last step named, gets the full text once, so the rules are in front of
the agent (live on Kiro CLI, an agent holding the edited file still repeated its
old behaviour when the step only named the rules; live on Kiro IDE, an agent in a
new chat once ignored a team rule its steering held). A pointer step also carries
`rules_held_note`, which tells the agent that the step's rules are the
memory text already in its context, and which files it carries instead, so it
applies them with no skill loaded. The command must also run inside that tool's chat (its own variable:
`CLAUDE_CODE_SESSION_ID`, `KIRO_SESSION_ID`, `OPENCODE`, `CODEX_THREAD_ID`; on
Kiro IDE, an open turn). Cursor and Copilot always get the text, and so does
every case where a record, a session id or a file is missing or unreadable. The records live in
`aidlc/.aidlc-engine/sessions/<session>.rules-held.json`, `.rules-delivered.json` and,
on Kiro IDE, `.turn-open`.

A delivery counts only when the reply could reach the agent whole. On Kiro IDE,
the engine records a delivery as it prints the step, so a `next` or `continue`
whose stdout the agent sent elsewhere (a pipe into any program, a `$(...)` or
backtick capture, a `$x = ...` assignment, a discarded stream) would still be
on record. The guard card notes every shell call it lets through, and the next
card (catch-up, which stands in for Kiro's missing after-command card) reads
that command's shape with the same parser the file-redirect refusal uses and
forgets what the chat's last step named (`forgetRulesDelivered`), so the chat's
next step carries the text again, once. Nothing is refused and nothing is shown;
a redirect to a file is still refused before it runs (see the [Kiro guide](../guide/harnesses/kiro.md#how-hooks-work-on-kiro)).

A harness whose host keeps less of one shell result declares a smaller budget as
`directiveMaxBytes` in its `tools/data/harness.json`, and every directive the
agent is handed stays at or under it. Copilot declares 19,000 bytes: VS Code's
`run_in_terminal` tool keeps a result whole only up to 20,000 characters and
otherwise saves it to a file and shows a preview and the tail, which no hook
can read a directive from.
Under that budget most shipped stages do not fit inline (their run-stage and
rules come to 18 to 21 KB), so they arrive as one `load-steering` part and then
the run-stage: one extra `continue`, for every stage and, in Construction, for
every stage of every Unit. Each part's rule text gets what the budget leaves
after the part's own fields and the directive's notices and advisory.

The first run-stage a chat sees for this workflow also carries the conductor
persona (about 10 KB): the workflow's opening stage, and then any chat that was
not handed it (a new chat on work under way, or one that compacted away what it
held). On Copilot and Cursor, whose commands do not name their chat, only the
workflow's opening run-stage carries it.
When that run-stage would not fit the budget even without its rules, which a
long knowledge roster can cause, the persona travels alone on the delivery's
first part (`conductor_persona` on `load-steering`) and the run-stage follows
without it, carrying its rules itself when they then fit. A step that still cannot fit is answered with an `error` directive
that names its size, the limit (as the host's only when a harness declares one),
and what to change, so the command succeeds and the conductor stops instead of
retrying.

A value in the project's harness.json counts, but a native engine never lets it
exceed the value in its own runtime copy of that harness: the smaller wins, so a
release that lowers a host's budget reaches projects configured earlier, and a
larger project value cannot raise it. A project configured before the field
existed has none there, and `aidlc config` will not refresh it while a workflow
runs, so a native engine then reads the field from its own runtime copy of the
harness that file names (`runtime/<name>/` beside the binary, through
`releasedHarnessData`). An update therefore reaches a workflow already under
way. If that copy is missing or unreadable, the engine keeps the 28 KiB cap. A
Bun engine reads all of its data from its own tree, so it needs no such copy.
With more than one harness installed in a project, the limit does not rest on
telling which host prints the result (a command no tool's mark is on runs on
`.claude` before Copilot's `.aidlc`), so the smallest limit any installed harness
declares wins (`directiveLimitFor`).

Each part carries an 8-character `receipt`: the first characters of an HMAC over
the part's payload (stage, part number, bundle and directive digests, route and
state digest, and how the rules were cut into parts), keyed by the machine-local
steering key. A `continue` whose cut no longer matches, because an update or an
edited harness.json changed the limit, starts the rules over from part one, so
parts cut under two limits are never mixed. The receipt and the ready
`next` command are printed FIRST in the part, ahead of the rule text, so a host
that truncates long tool output can never discard the cursor. The payload itself
is stored on the active-directive marker (`steering_payload`), alongside
`steering_payload_receipt`, the payload's MAC under the local key. Both
`load-steering` and `run-stage` publications store that binding. Nothing the
conductor types is trusted for routing: the presented receipt proves possession
of the current part, while the stored receipt authenticates a fallback route
hint. Eight signed characters are a weaker signature
than the former 610-character envelope, deliberately: the threat is a confused
model copying a string, not an attacker, and an attacker with the key on the
same disk defeated the envelope just as easily.

The active-directive marker is the authoritative continuation cursor for every
shipped harness. Cursor identity is the canonical project, active space/record
path, intent UUID, complete state SHA-256 plus presence, and the installed
harness name from `tools/data/harness.json`. Harness directories alone are not
identities: Kiro and Kiro IDE share `.kiro`, while Copilot and opencode share
`.aidlc`. New marker publications record the harness as `cursor_harness`;
existing v2 markers without that field remain readable for migration.

`continue <receipt>` takes the active-directive lock, compares the receipt with
the marker's current part in constant time, revalidates state and route from the
stored payload, and atomically replaces the cursor with the prepared successor
(the next part, or the run-stage) before writing stdout. Two processes racing the
same receipt therefore have exactly one winner. A receipt can start with `-`, so
`continue -- <receipt>` reads the same as `continue <receipt>`.

An unmatched `continue` normally answers as a bare `next`: a mistyped or
consumed receipt, a receipt presented after the run-stage, a race loser, or
state or route that moved underneath. Stateful workflows route from their state
file regardless of the stored route hint: the answer is what `next` would give,
the run-stage when it carries its rules and part one again otherwise, since a
conductor that holds parts 1..k-1 is indistinguishable from a compacted
context. A stateless route replays the marker's scope, stage, and single-run flag
only when `steeringPayloadAuthentic` verifies `steering_payload` against
`steering_payload_receipt`. An edited route or a legacy marker without that
receipt is not trusted. Without state and a verified route, the engine emits an
error directive saying the receipt matched no current part and the stored route
could not be verified; the runner must issue a fresh
`next --scope <scope> --stage <stage>`, adding `--single` for a single run. Lock
contention returns a `continue` error that asks for the same command again.

A marker for an isolated run's step (its run-stage, a rule part, or the Plan
Approval question asked over it) carries `single: true`. While the Code
Generation step issued last carries it and the run's `single-stage:code-generation`
attempt is open, `resolveTestingPosture` builds the Testing Contract to the run's
recorded Test Strategy (`isolatedCodeGenerationTestStrategy`), so every check of
that contract agrees with the run. Any other step leaves the contract on the
workflow's own `aidlc-state.md`. The engine itself does not read the marker for
this: it decides Plan Approval before it publishes its step, so it sets the
route it is answering (`setTestingPostureRoute`), and a workflow `next` after an
interrupted isolated run keeps the workflow's contract. While that attempt is
open, its plan step and plan question (`plan_approval.next`), the plan-approval
guard's refusals, the rules-arriving line and the line for a build whose record
could not be written name the run's own
`next --stage code-generation --single --scope <the scope it started with>`
(`stepNextCommand`), since a bare `next` routes the main workflow.

Copilot answers the same way. The adapter claimed the call as `continue`, and
the engine publishes the `next` answer under that claim, so the attempt settles
like any other delivery and no recovery `next` is needed. A tracked Copilot
attempt reuses the retained directive only when it loses a `continue` race (it
then reads the winner's successor from the marker), so a replay after the
run-stage gets what a fresh `next` gives: part one again when the rules came in
parts, as on the other harnesses. As for a tracked `next`, a claim superseded before publication (a
newer attempt, a human turn in the owning chat, a compaction, or a duplicate
sharing an attempt whose result is already bound) is refused instead: the error
says the `continue` was overtaken and names the `next` command to run. A shell
call Copilot hands back while the command still runs is none of these: its
post-tool result holds no step yet, the claim stays as it was, and when the
command ends the engine publishes its answer under that claim, which the agent
then reads from the finished command; no post-tool settle follows, so the
attempt stays pending with its result bound until the chat's next claim.

When the adapter cannot find or trust its own coordination record for an AI-DLC
command (no record for this project and intent, a record it cannot read, or a
workflow state that moved after the record was written), it does not refuse,
unless the record is readable and another chat owns it, which stays that chat's
step. It lets the command through untracked, and the
engine answers from its own view of disk: the next part when its marker matches
the receipt, the current step when it does not. A refusal there could only send
the agent back to `next`, and a record the hook and the terminal disagree about
(a project path spelled two ways, for example) would refuse the following
`continue` the same way, a loop with no way out. The pass leaves one advisory
`COORDINATION_STOOD_ASIDE` audit row with the command kind and the reason, never
the command text or receipt, only in a shard that already exists, and only when
the audit lock is free at once, so a busy lock never holds the command. An
untracked run publishes a record no chat owns, and the chat that continues it
next takes it over, as a fresh `next` would, so the following `continue` is
tracked again. Another chat's step, a call that reuses another pending call's
id, a duplicate of a pending call, a legacy Resume marker, and lock contention
are still refused, because each names a step that works.

Fresh `next` uses the same lock and must publish its first work directive before
stdout on all harnesses. It is an explicit reset. A `next` whose answer is the
directive the marker ALREADY records for this state publishes nothing at all: it
returns that directive verbatim, with no revision bump and no fresh receipt, so
re-asking does not reset anything. Publishing is continuation bookkeeping, never
an authority event: it does not clear a Plan Approval challenge, retire a
receipt, or reset the plan-approval runtime state. Receipts are deterministic
(the same part in the same state yields the same receipt), so a reset re-issues
the same receipt bytes: if `next` commits before a concurrent `continue`, that
continuation may consume the reset receipt; if `continue` commits first, the
later `next` supersedes its successor and restores the first directive. Commit
order, not process start time, is authoritative. Marker contention produces an
error directive and no unrecorded work directive.

Crash and retry behavior below assumes a state file or an authenticated stored
route:

| Boundary | Cursor and retry |
| --- | --- |
| Before marker rename | The old receipt remains current. A dead owner is reclaimed by the existing lock reaper; retry the same receipt. |
| After rename, before stdout | The successor is current. Presenting the old receipt is answered with the current step; the cursor is at-most-once, not exactly-once delivery. |
| After stdout begins or completes | The successor is current. If receipt of the complete directive is uncertain, run `next` or present the receipt again; either answers with the current step. |
| Final `run-stage` | The marker has no current-part receipt, but retains `steering_payload_receipt` to authenticate its stored route. A replayed receipt returns the run-stage, byte-identical to `next` (on Copilot, part one again, byte-identical to a tracked `next`). |

Compatibility recovery remains atomic. Missing, malformed, oversized, and v1
markers permit one natively validated continuation to bootstrap and publish its
successor under the lock; concurrent recovery callers then see that successor
and lose. A pre-change v2 marker without `cursor_harness`, or one written by a
different installed harness, migrates only when its exact project, intent,
state, and current-receipt digest match. A mismatch follows the same fallback
above: stateful routing from state, or stateless replay only with a verified
`steering_payload_receipt`. Legacy markers without it provide no trusted route
hint. Fresh `next` is the universal reset. Hook marker reads remain fail-open
for their advisory purpose, and Post/host hooks may read or enrich delivery
evidence but never authorize replay.

The Stop hook's end-of-turn note never repeats the rule text and names no
receipt: it is one plain line the person can read. The conductor continues with
the receipt it holds, and the engine re-serves the current part when that
receipt is presented; with none, a fresh `next` restarts at part one, which is
always complete. Hook output is capped near 10 KB on every harness (Claude Code
10,000 characters, Codex about 2,500 tokens, Kiro CLI 10,240 bytes, Copilot
10 KB), so a payload re-feed would be cut or spilled to a file.

Upgrade and rollback must be quiescent: replace the engine, library, hooks, and
generated harness tree together while no AI-DLC command or hook is running.
Run fresh `next` after upgrade, rollback, or re-upgrade; an in-flight
pre-upgrade token has no receipt and follows the fallback above, so a stateless
run without a verified stored route must name its scope and stage again. Older
releases ignore `cursor_harness`, `steering_payload`, and
`steering_payload_receipt`, but rolling back restores their historical token
transport until the fixed release is reinstalled. Mixed old/new tool files are
unsupported.

The exactly-one-winner claim requires one local filesystem with coherent
cross-process visibility, exclusive directory creation, stable regular-file
reads, and atomic same-filesystem rename for the marker and lock paths.
NFS/SMB/FUSE/object-synchronized folders that do not honor those primitives
are unsupported. The implementation does not `fsync` the candidate or parent
directory, so sudden power-loss durability is outside the claim.

Harness-specific residuals remain outside cursor authority. Pre-state
continuations use the same cursor under the active space's `bare-space` bucket,
with `state_present: false`, `intent_uuid: null`, and the SHA-256 of empty state.
They therefore retain the same one-winner guarantee before an intent exists.

| Harness | Residual host behavior |
| --- | --- |
| Claude | Stop retention, transcript reading, compaction, and session ownership remain hook-owned. |
| Codex | Resume, compaction, and delivery behavior remain Codex-owned; the cursor creates no host correlation. |
| Copilot | Adapter claims, Post settlement, Resume, ownership, conversation, delivery evidence, and Stop counts remain Copilot-only marker enrichment. |
| Cursor | Hook correlation and subagent ledgers remain advisory and cannot authorize replay. |
| Kiro CLI | Transcript-free Stop/conversation markers remain hook-owned. |
| Kiro IDE | Modern and legacy IDE event/session differences remain adapter-owned. |
| opencode | Plugin and session lifecycle evidence remains host-specific and read-only for replay. |

The cursor guarantees one successful receipt consumption. It does not guarantee
exactly-once `run-stage`, `report`, or `park` execution and does not change
Cancel, prompt, compaction, TUI, Stop retention, Resume, ownership,
conversation, or count semantics.

### PostToolUse: rebuild-stage-graph.ts

**Source:** `.claude/hooks/aidlc-rebuild-stage-graph.ts`
**Trigger:** After every `Bash` Claude Code tool call (matcher: `"Bash"`)
**Purpose:** Relay an engine `error` directive's exact message to the human, bind a pre-workflow session to the intent created by its shell call, and recompile `runtime-graph.json` when a transition-class audit event has just landed

**Processing steps:**

1. **Engine error relay:** Before any workflow or graph filter (the engine also errors before an intent exists), write one JSON line carrying `systemMessage` and (on Claude Code and Codex) a PostToolUse `additionalContext` note when the call qualifies; see [Engine error relay](#engine-error-relay) below. When it writes nothing, the call may instead hand the model the setter's say-once note (see the end of that section). Every other call writes nothing to stdout.
2. **Session binding:** Before graph filters, pair the PostToolUse event's exact `session_id` with the successful `intent-create` result's record and space. Resolve that record through `intents.json`; stamp an unbound session, or preserve existing ownership and write a short-lived handoff receipt naming the original and newly active intent UUIDs.
3. **Command filter:** Only `bun .claude/tools/aidlc-(state|jump|bolt|utility).ts` invocations pass the graph early exit. `aidlc-runtime.ts` is rejected explicitly (recursion guard).
4. **Audit-existence guard:** Exits cleanly before init (no `audit/` shard yet).
5. **Health heartbeat:** Writes `.aidlc-engine/hooks-health/rebuild-stage-graph.last`.
6. **Tail-read:** Splits this clone's own `audit/` shard, where every row a command writes lands, on `\n---\n` and takes the last 3 blocks (the upper bound a single `approve` call appends).
7. **Event-class filter:** Recompiles only when one of the last 3 blocks carries `GATE_APPROVED`, `STAGE_STARTED`, `STAGE_AWAITING_APPROVAL`, `AUDIT_MERGED`, or `WORKFLOW_COMPLETED`; when the record has no `runtime-graph.json` yet and any of its shards holds one of them; or when another clone's shard is newer than `runtime-graph.json` and holds one (a teammate's transition that came with a pull, compiled once). Exits on no match.
8. **Dispatch:** Runs `runtime compile` through the selected channel (`aidlc engine runtime compile` on a native install, `bun aidlc-runtime.ts compile` on a Bun projection). On non-zero exit, records a hook drop for `--doctor`; never blocks the parent Bash call.

#### Engine error relay

The conductor skills used to rely on the model alone to print an `error`
directive's `message` verbatim. Live Full Suite traces showed it rewording 11
of 14 such messages. Where the harness can show hook output to the human, the
hook now carries the exact bytes instead.

`engineErrorRelayMessage(command, toolResponse)` in `aidlc-lib.ts` decides.
It returns the message only when both gates pass:

- **The command.** `literalOrchestrateVerb` must find exactly one literal
  framework engine invocation of `next`, `continue`, `report`, or `park`. It
  accepts native `aidlc engine orchestrate <verb>` and `aidlc <verb>`, the Bun
  dispatcher `bun <harness-dir>/tools/aidlc.ts engine orchestrate <verb>`, and
  the direct `bun <harness-dir>/tools/aidlc-orchestrate.ts <verb>`, each with
  an optional `cd <absolute dir> &&` prelude, `env`/`command`/`exec` wrapper,
  `--project-dir`, and trailing `2>&1`. It uses the same literal shell grammar
  as the Stop hook's classifier. Chains, pipes, redirections, command
  substitution, `bun run`, other engine tools, and `echo`/`cat` of a saved
  directive never qualify.
- **The output.** The tool's stdout (Claude Code's `tool_response.stdout`, or
  the plain string Codex and the opencode plugin deliver), after removing only
  the Git Bash `/tmp` startup diagnostic, must be exactly the canonical
  one-line JSON `emit()` writes. That JSON must validate as an `error`
  directive under the frozen contract. Pretty-printed, concatenated, embedded,
  or extended JSON fails, as does output that merely contains the word error.

The relay needs no workflow state and never blocks: the hook still exits 0.
`engineErrorRelayLine` writes one JSON line with two parts:

- `systemMessage`: a fixed line in the plain user-facing voice (`The workflow stopped with this error:`) and, on the next line after `> `, the exact `directive.message`, for the person. Engine errors can quote values from the project (a scope name, a path, a setting), so the harness's own words stay on the fixed line and the engine's are quoted below it, and only a message that is one line of printable text (at most 2,000 characters) is relayed, which keeps all of it on the quoted line. A multi-line or control-bearing message writes no line and no note, so the skill's verbatim-print rule carries it as before.
- `hookSpecificOutput.additionalContext`: `ENGINE_ERROR_RELAY_NOTE`, for the
  model. It says the person has already been shown the error exactly as
  written, and tells the model not to repeat or reword it, not to retry or
  work around it, and to end its turn.

A `systemMessage` never reaches the model, so without the note the conductor
could not tell the relay fired. A live Claude Code probe with only the prose
rule saw the model retry the failed command. The Claude and Codex skills
therefore key their `error` rule on the note. With the note, they add no text
of their own. Without it (for example, a chained command the relay does not
recognize), they print `directive.message` verbatim.

`ENGINE_ERROR_RELAY_HARNESSES` names the harnesses that receive the line:

| Harness | Channel | Conductor skill `error` rule |
|---|---|---|
| Claude Code | PostToolUse stdout; Claude Code shows `systemMessage` to the person as a hook message (`PostToolUse:Bash says: <message>`) and adds the note to the model's context | With the note: STOP and add nothing. Without it: print verbatim and STOP |
| Codex | The adapter forwards the same line; Codex documents PostToolUse `systemMessage` as a warning in the UI or event stream and `additionalContext` as developer context. The duplicate delivery does not repeat it | Same as Claude Code |
| opencode | The plugin turns `systemMessage` into a TUI toast (`client.tui.showToast`, variant `error`); a headless run has no TUI and shows nothing. The line carries no note, so the model gets none | Print verbatim and STOP: a toast is transient, so the chat copy stays |
| Kiro CLI | None: exit-0 hook stdout is added to the agent's context, not shown to the person | Print verbatim and STOP |
| Kiro IDE | None: hook stdout reaches the agent only at session start and prompt submit | Print verbatim and STOP |
| Copilot | None: PostToolUse output can only modify the model's tool result or add model context | Print verbatim and STOP |
| Cursor | None: `postToolUse` output is model context (`additional_context`) | Print verbatim and STOP |

On the relay-less harnesses the hook writes nothing, so no line reaches the
model's context there either. The Claude channel was checked live with Claude
Code 2.1.283; the Codex and opencode channels follow their documented hook and
SDK contracts and are unit-tested at the adapter boundary (`t349`).

No hook relays the setter's line when a check of the person's is switched off
from a chat, on any harness, so the agent says it, and one line for the agent
says the lines are the person's: "Say this to the person once, word for word:".
Codex and opencode draw the first lines of a command's output in their tool
panel, so that order goes where only the model reads it, wherever the harness
has such a note (`SAY_ONCE_NOTE_HARNESSES` in `aidlc-lib.ts`: Claude Code,
Codex, opencode). There `config set` (and `config-change`) prints its lines
alone and leaves the order with its lines for this chat
(`leaveSayOnceNote`, `aidlc/.aidlc-engine/sessions/<session>.say-once`), and this
hook hands it to the model once, as PostToolUse `additionalContext`, on the
chat's next shell call, which is the setter's own as a rule
(`sayOnceNoteLine`). The note stands on the chat's newest messages when it is
left: once the person has sent another message, it is dropped, never said late. Claude
Code reads it as hook context and Codex as a developer message, and neither
draws it; the opencode plugin puts it after the result the model reads
(`output`), while the TUI draws the call from `metadata.output`. Kiro CLI,
Kiro IDE, Copilot and Cursor, and any call where the note cannot be left, print
the order first and then the lines, as the one carrier. The engine's steps that already have the agent print the setter's
output as it is (`configSetCommand`, and the typed `config set` the engine runs
itself) pass `--verbatim`, which leaves the order out. At the person's own
terminal it is never printed.

On Claude Code's interactive CLI (where the question box carries a gate's
lines, `gateNoticesInBox`) a line the engine owes the person that its writer
marks (`tool` on its entry in `aidlc/.aidlc-sessions/<session>.person-lines`:
the move forward's line, or the line that a build's look at a team's repository
did not answer) is shown by this hook as a `systemMessage` after the
shell call that made it, right under that call, and taken off the chat's
waiting lines first, under the workspace audit lock, so it is shown once; no
step hands it to the agent, which gets it with the person's next message
(`record-human-turn.ts`). Beside a relay line or a say-once note it waits for
the next shell call, and one an earlier command left rides the next step as
before. One kept for the reply (a landing settled by hand, a plan closed, the person's messages a step left out) is this
hook's after a call that ends the turn in a question (a `log decision`, but for the
plan approval batch, the step of a question of the engine's own, or a
Construction checkpoint's question, `showReplyLinesWithThisCall`); otherwise the gate's box or the Stop hook shows it. Under the SDK, `claude -p`,
unattended and on every other harness it rides a step as before. One line is shown
by this hook in Codex's terminal too: how many of the person's messages a step
left out; elsewhere on Codex a step carries it.

See [Runtime Graph](13-runtime-graph.md) for the compile lifecycle and the locked schema.

### PreCompact: validate-state.ts

**Source:** `.claude/hooks/aidlc-validate-state.ts`
**Trigger:** Before Claude Code compacts the conversation context (matcher: `*` = always)
**Purpose:** Section presence check (informational only, does not block compaction) and a `SESSION_COMPACTED` audit row

**Processing steps:**

1. **State file guard:** Exits cleanly if `aidlc-state.md` does not exist.
2. **Section validation:** Checks for two mandatory sections using `grep -q`:
   - `## Stage Progress` -- the checklist of all stages with completion status
   - `## Current Status` -- current phase, stage, and scope
   Outputs a WARNING if either section is missing (informational only -- cannot block compaction).
3. **Directive invalidation:** When the compacting chat owns the active directive (each Copilot chat does: the Copilot adapter records which chat ran each engine command), marks it out of date (`kind: "error"`, `context_epoch` + 1), so the conductor runs `next` before it acts again; the engine's Plan Approval question stays open. A directive no chat owns is left as it is. The marker records when and why (`out_of_date`, below), and a recorded approval is kept.
4. **Audit row:** Appends `SESSION_COMPACTED` (Current Stage, State Validity) when the audit trail exists; it never creates the trail.

**Why this matters:** Context compaction discards conversation history. If compaction happens mid-stage, the model loses awareness of what it was doing; the state file, the audit trail and `next` survive it, so the work picks up from the engine.

### SubagentStop: log-subagent.ts

**Source:** `.claude/hooks/aidlc-log-subagent.ts`
**Trigger:** When any subagent (Claude Code Task tool invocation) completes (matcher: empty = always)
**Purpose:** Clear background-dispatch state and log subagent completion events to the audit trail

**Processing steps:**

1. **Project directory resolution:** Same multi-fallback pattern as write-audit-log.ts.
2. **JSON parsing:** Extracts the session identity, `agent_type` (defaults to `"unknown"`), `agent_id`, and `last_assistant_message` (truncated to 200 characters). A stop with no `agent_type` whose `agent_transcript_path` is an absolute path where no file exists ends the hook here, with no ledger change, heartbeat or row. The stop Claude Code sends for the summary of a compaction is an example.
3. **Background entry completion:** Removes one in-flight entry for the completing session under the workspace lock, preserving overlapping workers and other sessions.
4. **Workflow-state guard:** Exits silently unless the session-selected work is live: its `aidlc-state.md` has `Status: Running`, or a stage run on its own (`--single`) is open on it after it finished, or no work is selected while such a run is open in the space's own record. A `hook_event_name: "SubagentStart"` payload, which Cursor's and Kiro IDE's adapters forward when they let a helper go, records `SUBAGENT_DISPATCHED` (`recordSubagentDispatch`, the writer the dispatch hook shares) and stops there: no ledger change, no heartbeat, no completion.
5. **Health heartbeat:** Writes to `.aidlc-engine/hooks-health/log-subagent.last`.
6. **Entry assembly:** Emits canonical `SUBAGENT_COMPLETED` event via `appendAuditEntry`. Fields: Timestamp, Event, Agent Type, and optionally Agent ID and truncated Message.
7. **Atomic locking:** Uses the shared lock helpers for both the workspace in-flight ledger and the intent audit write.

**Fires for every dispatched agent:**
- Stage 2.1 (Reverse Engineering, `mode: pipeline`) -- fires twice per repo: `aidlc-developer-agent` code scan, then `aidlc-architect-agent` synthesis
- Stage 3.5 (Code Generation, `mode: subagent`) -- `aidlc-developer-agent` (fires once per unit of work)
- Ensemble stages (`mode: mob`, or `subagent` with support agents) -- fires once per dispatched collaborator and per lead dispatch (e.g. user-stories fires for each of its three collaborators)

Workspace detection (0.2) used to be a subagent; it now runs deterministically inside `aidlc-utility intent-create`, so this hook no longer fires during initialization.

---

### Stop: aidlc-continue-workflow.ts

**Source:** `.claude/hooks/aidlc-continue-workflow.ts`
**Trigger:** When the conductor tries to end its turn (matcher: empty = always, while `/aidlc` is active)
**Purpose:** Enforce the interactive forwarding loop, while delivering each engine error diagnostic once and allowing terminal or legitimate wait outcomes

This is one of the framework's six flow-altering hooks, alongside the five PreToolUse controls below. It may return `{"decision":"block"}` to stop the turn from ending (on Claude Code 2.1.163 or later the carrying-on line goes as `hookSpecificOutput.additionalContext`, which keeps the turn going the same way and is drawn as feedback, not an error); the other eleven hooks observe and exit 0. On the gated, conversational path the conductor (the LLM) holds the loop because only it can ask the human a question — so if it forgets to consult the engine, the workflow drifts. This hook removes that dependency on the LLM's diligence: the loop is enforced by the harness.

**Processing steps:**

1. **stdin idiom:** Mirrors `log-subagent.ts` — a TTY means no Claude Code JSON is coming (test/debug), so it allows the stop. Otherwise it reads the Stop-hook JSON, from which it needs only `stop_hook_active`.
2. **No-op outside AIDLC:** If there is no active intent's `aidlc-state.md` under the project dir, there is nothing to enforce — it allows the stop. The frontmatter `Stop` matcher already scopes the hook to `/aidlc`; this is defence in depth so a non-AIDLC session is never blocked.
3. **Observe the engine:** Off Copilot (whose retained step stands in for the probe), when the record already shows the ending turn owes no step, the hook lets it end without asking: the work is parked where it stands by a park that ends the turn (step 6's rule), at a State Version this build reads and in no checkout whose Unit scope stamp routes its own Unit, or the ending turn was conversational (step 10's reading) with no Codex helper left running, where a helper of this chat still in flight keeps the reply's kept lines waiting. Otherwise it runs `aidlc engine orchestrate next --project-dir <dir>` through the selected channel as a read-only observation (`AIDLC_STOP_HOOK_PROBE=1` on the spawn) and parses the directive `kind` plus the bounded `message` carried by an error directive. It does not re-derive state - it composes the engine. The probe publishes no directive, rotates no Plan Approval authority, clears no challenge or receipt, and touches no marker; see [Observers never write authority](#observers-never-write-authority).
4. **`done` → allow:** If the directive is `done`, the workflow is complete; the hook emits nothing and exits 0 (the precedent non-blocking pattern), then clears the recursion counter.
5. **`notice` → allow:** If the directive is `notice`, the engine has produced a terminal informational hand-off (currently the unscoped-main team Unit fan-out notice); the hook allows the stop and clears the counter without advancing state.
6. **`parked` -> allow:** If the directive is `parked`, the workflow was intentionally parked mid-flow for a later session (`aidlc-orchestrate park`); the hook allows the stop and clears the counter, exactly like `done`. This is the supported multi-session exit: without it, the only clean stop is `done`, which an agent on a long workflow can only reach by rubber-stamping the remaining stages (#367). **Autonomy guard (#365):** the `parked` allow is suppressed under autonomous Construction (`Construction Autonomy Mode: autonomous`), so a `parked` directive there falls through to the cap-bounded block and the loop keeps moving. A park the person asked for (`Parked By: person`, written only when the conductor says they asked, with `park --person-asked` or `--park` on their approval or answer, and a reply of theirs is on record) still ends the turn.
7. **`ask` -> allow:** If the engine is explicitly waiting for human input, the hook allows the turn to end. A guard-recovery ask whose ways on are the agent's own work (`agent_work: true`, such as a review request or the revision a refusal left to finish) is no question for the person: it is pending work, and the hook hands it back like a `run-stage` (the probe reads the refusal streak as recorded, so it sees the same own-work ask the agent holds).
8. **`error` -> deliver once within the retention bound:** The hook fingerprints the active intent UUID, session ID, canonical state digest (the one the no-progress signature uses, so cache-only fields such as `Last Updated` do not count), stage, and bounded message. It keeps the 32 most recently delivered fingerprints in FIFO order under `<record>/.aidlc-engine/stop-hook/error-directive.json` as `{"fingerprints":["<sha256>","..."]}`. A new fingerprint best-effort emits `ERROR_LOGGED` and blocks once with the bounded engine message quoted verbatim. Repeats do not refresh the FIFO: A -> B -> A delivers A once, and interleaved sessions retain their own keys. The 33rd distinct error evicts the oldest; that evicted error can then be delivered and audited again. Locked atomic persistence prevents lost updates across sessions. Fingerprint I/O fails open, and audit failure never changes the decision.
9. **Unknown kind -> allow:** A kind outside the public 11-value directive union and the hook's internal `rehydrate` sentinel has no safe continuation semantics, so it records a drop and allows the stop.
10. **Legitimate turn stop -> allow:** If the directive is pending but the conductor is correctly parked on a human, a matching in-flight background subagent, a compose gate, a Resume choice, or (on Copilot; elsewhere step 3 has already let it go) a conversational response, the hook allows the stop and records a trace line in `continue-workflow.trace` rather than spamming the nudge; a trace line is a normal decision, so doctor never counts it as a drop. Qualifying evidence includes Esc, a state-bound sessionless Resume marker (`ask` + `waiting`), the current stage checkbox `[?]`/`[R]`, an active team `(stage, Unit)` gate's audit status, an in-progress stage with an unanswered file-backed question, a current-stage `DECISION_RECORDED` with no later `QUESTION_ANSWERED`, the engine's open in-flight compose question, a fresh in-flight entry for the current session, or a conversational ending turn. Background and Resume state are session-isolated; autonomous Construction suppresses the Resume wait and the background wait only under an unattended driver (`AIDLC_UNATTENDED=1`). Positive-confirmation only: missing, stale, foreign-session, or malformed evidence falls through to the bounded block below. See "Turn-stop carve-outs" below.
11. **Attended run -> allow:** In an attended, gated run (no `AIDLC_UNATTENDED=1`, and `Construction Autonomy Mode` is not `autonomous`), a pending directive that no carve-out above explains ends the turn, with a trace line: the record cannot tell a question the conductor asked in prose from a quit, and the person is there, so their next message carries the work on. The block below is where the work carries on by itself. One stop is not let go here or by the conversational case: on Codex, a turn that handed a helper work (`spawn_agent` or `followup_task`) and, after the last such call, neither waited for it (`wait_agent`) nor heard back from it (an `agent_message` item in the rollout). Codex starts no turn when the helper finishes, so that stop goes to the block below, under the same cap.
12. **Pending -> block and inject:** Under autonomous Construction or in a run nobody attends, for any other known pending directive - `run-stage`, `dispatch-subagent`, `invoke-swarm`, `present-gate`, `print`, or recovery `rehydrate` - it prints `{"decision":"block","reason":"AI-DLC is carrying on with <stage>."}`, so the same session resumes. On Claude Code 2.1.163 or later (read from the version Claude Code stamps on every transcript entry; an older or unreadable version keeps the block) the same line goes as `{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"AI-DLC is carrying on with <stage>."}}`: Claude Code shows it as "Stop hook feedback: ..." instead of "Stop hook error: ...", with no error notification, and keeps the turn going under the same `stop_hook_active` input and cap (its changelog, 2.1.163). Every other tool's adapter reads the block, so they keep it, and so does the problem line below, where the error label is true. The reason is one plain line: the stage by the name status uses, the Unit when one is named, and no stage after a finished Unit's step, a result that moved the work on under unit-major Construction, or missing or stale evidence. It carries no command, slug, or receipt (see the security property below), and it is the same line on every tool. What the conductor does with it is in every conductor SKILL ("When AI-DLC carries on by itself") and in the session-start context, which is sent again after a compaction: record a question it showed before recording it with `engine log decision` and end the turn without asking again or saying anything else (the one wait the hook cannot see, so the person sees the question once), `aidlc-orchestrate park --person-asked` when the person asked to stop or pause, `continue` with the rules receipt it holds, finish a stage whose `run-stage` it still holds and run the `report` built from that directive (its stage, plus `--unit` in team-owned Unit work and `--single` in an isolated run), or run one fresh `next`. The conductor says nothing about the line on any tool. The hook knows its own re-prompt by the host's mark, never by its words: Claude Code's `isMeta` on the injected entry, or Codex's `<hook_prompt hook_run_id="stop:...">` wrapper around the whole message, with nothing inside it read. Any other message is the person's, whatever it says.
13. **Fail open:** Any unexpected failure (unreadable state, an engine that exits non-zero or returns no parseable directive, malformed stdin) allows the stop and records a drop. Failing open is the only safe failure mode for a hook that can otherwise trap a turn. Failing open never means falling through to a write: the probe path has no write to fall through to, and a barrier violation is one of the non-zero exits this step absorbs.

On Claude Code's interactive CLI, a stop the hook lets through that ends the turn also prints the chat's lines kept for the reply (a landing settled by hand, a plan closed, the person's messages a step left out) as one `systemMessage`, which Claude Code draws as "Stop says: ..." under the last message, after a carried-on stop too, without carrying the turn on; a block never does, nor a stop while a helper this chat started still runs. Finished work still shows them.

**Cursor background agents.** The Cursor adapter never invokes this hook for a
background agent's stop, since the nudge would tell a side worker to run `next`
and reset the foreground conversation's steering. `is_background_agent` arrives
only on `sessionStart`, `beforeSubmitPrompt`, and `sessionEnd`; the adapter
keeps `aidlc/.aidlc-engine/sessions/cursor-subagents/background-<conversation-hash>.marker`
while a conversation is flagged, reads it for flagless stop payloads, and
removes it at `sessionEnd` (unknown identity is foreground). A background
`sessionStart` injects a hands-off note instead of the core session context, a
background prompt mints no `HUMAN_TURN`, and a background `sessionEnd` skips the
core session-end hook. No tool call is refused on this basis.

**Copilot delivered-directive path.** Copilot's PostToolUse adapter records only
bounded routing, continuation metadata, and an optional bounded error message for a successfully delivered
`next`, `continue`, `report`, or `park` result. On Stop, the shared hook may use
that supplied directive instead of probing a fresh `next`, but it still runs
the same terminal, human-wait, conversation, autonomy, and recursion checks in
the order above. Delivery is scoped to project, active intent, session when
available, workflow-state digest, owner/context epoch, and command attempt.
Compaction or state drift invalidates delivery. Compaction keeps an open Plan
Approval question as the active directive, so the person's answer after it is
still read and the guard still refuses writes until they answer. Missing or
invalid evidence returns bounded fresh-`next` recovery and never replays an old
continuation. Both direct probes and Copilot results use `aidlc-lib.ts
boundDirectiveMessage` to keep at most 2,000 UTF-8 bytes, cutting only at a
code-point boundary. ASCII messages of 2,000 characters are unchanged; 501
four-byte emoji become 500 on both paths, without a replacement character or a
discarded diagnostic.
A `report` `done` that carries `workflow_continues` (the step is recorded and
the workflow goes on) is not delivered as a stop point. If the conductor stops
there anyway, Stop names the stage the workflow moved to, within the usual
recursion bound, as the shared probe would; the conductor's step for that
line is a fresh `next`, and a person who asked to stop there is parked by the
SKILL's carrying-on rule. Under unit-major Construction it names no stage,
because Current Stage stays on the block's first stage while the walk moves
through each Unit's steps.

**Security property: the `reason` is never an override.** The person on every tool gets the same one line. Claude Code shows the reason to them as "Stop hook feedback: ..." (2.1.163 or later; "Stop hook error: ..." before that, and for the problem line), Codex as "Blocked by hook" followed by the whole reason, and Copilot shows it too, so there the conductor says nothing about it; Cursor, which posts it as a follow-up message in the chat, keeps that rule too. Kiro CLI shows none of a Stop block, opencode hands it to the agent as a hidden synthetic part, and Kiro IDE drops Stop output; there the conductor says nothing about it either, since the line comes only where the work carries on by itself or nobody attends. On every tool, a question the conductor just asked is recorded and the turn ends with nothing said; that step comes first in the SKILLs. The SKILLs say the line is AI-DLC's, not the person's, and `log decision` and `log answer` refuse a text that credits the hook with the person's confirmation ("user implicitly confirmed by hook trigger"); a question text that claims the person implicitly agreed is refused too, while the person's own words about consent rules in their app ("orders are implicitly confirmed after 48 hours") are theirs to record. So the reason is one line that names where the work carries on and no command, for example "AI-DLC is carrying on with Requirements Analysis.", never an instruction to do something new or out-of-band. What the conductor does with it is in every conductor SKILL ("When AI-DLC carries on by itself"). The error-specific reason is "The last AI-DLC step stopped on a problem: " followed by the engine message verbatim; it does not instruct `report`, restart the loop, or repeat until `done`. The same property holds for authority: the Stop hook can only ask the conductor to continue. It cannot mint, rotate, or clear Plan Approval evidence.

**Recursion guard: a stuck Stop-hook block always lets the turn go.** This bound is the Stop hook's own. A pre-tool guard that keeps refusing the agent's calls is a different failure that this bound does not cover; see the [recovery playbook](../guide/facilitator-guide.md#recovery-playbook). A Stop-hook block that re-fires forever is the one way this hook could trap a turn, so recursion is bounded two ways, both native:

- **`stop_hook_active`** — Claude Code sets this true when the current stop is itself the product of a prior Stop-hook block. The hook reads it as a signal that it is already inside a blocked sequence.
- **A no-progress counter** - the hook persists a bounded recursion record keyed on workflow and directive progress rather than audit length, so audit-only traffic cannot manufacture progress. The shared signature includes current stage, a workflow-state digest that excludes volatile `Last Updated` metadata, and a kind-specific directive identity: stage/Unit, load-steering part/receipt/content, run-stage wave, swarm units, and dispatched worker/repo. Copilot's session-scoped coordination marker adds the complete continuation-token hash, owner epoch, and active Resume status. A `report`, directive transition, or real takeover changes the applicable signature and resets a healthy loop; timestamp-only status synchronization does not. When the signature is unchanged across consecutive blocks, the counter increments. Once the no-progress streak reaches the ceiling - `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`, whose default is **run-mode aware: 2 in an interactive run and 8 under autonomous Construction** (interactive 2 so a chatting or pausing human is released after one nudge; autonomous 8 so an unattended loop, with no human to release it, runs to completion before letting go) - the hook **releases** the turn (allows the stop), so a stuck loop always lets go. In an interactive run the release is a trace line, not a drop, since it is the guard working as designed and how a person who pauses is let go; under autonomous Construction it is a drop, which doctor reports, since no person stops an unattended run. An explicit `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` overrides both defaults.

**Turn-stop carve-outs - legitimate waits are not punished.** These cases, where the conductor ends its turn for a positive wait signal, are handled so the hook never spams the nudge. In an attended, gated run a stop none of them explains ends the turn too ("An attended run ends the turn" below), so the nudges below are what happens under autonomous Construction or in a run nobody attends:

- **Esc is free.** Stop hooks do not fire on user interrupt (Esc), so a manual interrupt can never be trapped; no code is needed for that case. opencode is the exception: its stop seam is `session.idle`, which follows an interrupt too, so its adapter skips the Stop hook after a `session.error` with `MessageAbortedError` until the person writes again.
- **The approval gate is not free.** The Stop hook *does* fire when the conductor ends its turn to await an `AskUserQuestion` answer. At an approval gate (the current stage is `[?]` awaiting-approval) or in the Request-Changes loop (`[R]` revising) the engine still re-emits a pending `run-stage` for the in-flight stage, so without a carve-out the hook would block and re-inject the forwarding-loop nudge until the cap bled out, which is confusing at an interactive gate. So when the current stage's checkbox is positively `[?]`/`[R]`, the hook allows the stop. An open gate (`[?]`, or a team Unit gate awaiting approval) stops being a wait once the person has replied to it, by the two checks `approve` makes before it records their choice: a reply since the last decision (`humanRepliedSinceGate`) and since the gate was last shown (`personRepliedSincePresentation`). Their choice is then owed, so the turn carries on with the usual line. A reply the agent answers by showing the gate again (the change the person asked for made, or a review they asked for run) is a wait again: the steps that show it end the turn (the next bullet). A message that is only a command to AI-DLC, a question box closed with no answer, words sent to separate new work, or a reply another question took keeps the wait. The carry-on comes once per gate: the no-progress count stays at that position, so a second pick left unrecorded at the same gate, with nothing changed in between, is let go as before. This is **positive-confirmation only and fail-open**: a missing checkbox row and any parse error fall through to the cap-bounded block, so a genuine mid-stage quit is still nudged, and a reply record that cannot be read keeps the wait.
- **A mid-stage clarifying question is not free either.** Such a question parks the stage at `[-]` in-progress — the same checkbox state as a lazy quit, so `[-]` alone cannot be carved out. But the conductor must create a `<slug>-questions.md` with blank `[Answer]:` tags before asking (stage protocol §3), so an unanswered tag is a positive signal that a question is pending. The hook checks the canonical `<record>/<phase>/<slug>/` directory, or for a per-unit Construction directive, the exact `<record>/construction/<unit>/<slug>/` named by `next`; it does not accept a stale question from another unit. When the current `[-]` stage's questions file has an unanswered tag, the hook allows the stop. Under autonomous Construction (`Construction Autonomy Mode: autonomous`) it allows the stop while a person is there, as for a logged question: the person still answers a stage question, a summary confirmation or a Plan Approval the agent asks them. It is **strictly gated** for an unattended driver (`AIDLC_UNATTENDED=1`): only unit-major code-generation's exact, visible Plan Approval section with a blank/underscore-only answer tag is allowed to stop; a generic clarification question keeps the unattended loop running. Every other miss — no file, all answered, another unit, or a read/parse error — falls through to the cap-bounded block, so a genuine mid-stage quit is still nudged. (Immediate mitigation for any residual case: `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP=1`.)
- **A logged structured question is also a human wait.** Some non-gate prompts, especially the §13 learnings questions, do not add a blank tag to the stage questions file. Their required audit handshake supplies the equivalent positive signal: `DECISION_RECORDED` opens the current-stage question and `QUESTION_ANSWERED` closes it. While that decision remains unresolved and the current stage is `[-]`, the hook allows the stop so prose-rendering harnesses can wait for the next human message. A unit-major walk, and a Unit's checkpoint with its learnings question and approval, can run ahead of Current Stage: there the open decision of the active directive's stage counts too, as it does for the questions file. A resolved decision, or one for another stage, does not qualify. Under autonomous Construction it holds while a person is there; an unattended driver (`AIDLC_UNATTENDED=1`) waits only on a checkpoint question (the verification command, a plan approval, a summary confirmation, a Construction policy change).
- **The Construction autonomy question is a human wait.** At Construction entry (or after the skeleton checkpoint) the step carries `construction_policy.offer_autonomy: true`, and the conductor asks "Continue automatically" or "Review each checkpoint" without logging a question: only `bolt set-autonomy` records the answer, and a recorded answer stops the offer. While the probed `run-stage` still carries the offer, the hook allows the stop, so a host that asks in numbered prose is not pushed to ask again or answer for the person. Copilot's retained step does not carry the offer, so Copilot keeps its bounded path.
- **An in-flight compose proposal is a human wait.** The engine publishes its compose step as the open question (`composeGateOpen` reads it), until a `next` names another step or the approval's `recompose` changes the plan; while a running swarm batch is the step on record, that step stays and the question is not held. Under autonomous Construction it allows the stop while a person is there (they asked for the reshape); an unattended driver (`AIDLC_UNATTENDED=1`) has nobody to answer the gate, so there it does not.
- **A background subagent is an execution wait.** After rule delivery accepts an active-workflow `Task`/`Agent` call with `run_in_background: true`, or its Claude PostToolUse response reports `async_launched` for a call without that flag, `aidlc-deliver-stage-rules.ts` adds one entry to the workspace-locked `aidlc/.aidlc-engine/sessions/subagent-inflight.json` ledger, which every harness's ignore block keeps out of git. Entries carry the dispatching session identity; rejected or oversized dispatches add nothing. A ledger an earlier release left at `aidlc/.aidlc-subagent-inflight` is taken in by the next dispatch, completion or Stop: the old file is removed and its fresh entries join the ledger, so a helper sent before an update still holds its wait. `aidlc-log-subagent.ts` removes one matching entry on SubagentStop, preserving overlapping workers in the same session and all workers in other sessions. The Stop hook allows the conductor's turn to end only while its own session has a fresh entry no older than two hours; stale entries are pruned, and foreign-session or malformed state fails closed. A resumed chat (SessionStart `resume`) clears the entries its earlier process left, since a quit sends no SubagentStop and none of those helpers runs on; a compaction keeps them. Under autonomous Construction it allows the stop while a person is there, and the helper's completion carries the work on, as in a gated run; an unattended driver (`AIDLC_UNATTENDED=1`) has nobody waiting with the helper, so there the forwarding stays enforced.
- **A conversational turn is not free either.** During an active workflow a human who just wants to chat (ask a question, discuss a decision) should not be nudged back into the loop. The hook allows the stop when the most recent genuine human prompt was answered with **no** workflow-engine engagement. On Claude Code that prompt can be a message the person typed while the agent was working ("hold on"), which Claude Code keeps as a queued attachment with `origin.kind: "human"` instead of a user row (`claudeQueuedMessageOrigin` in `aidlc-lib.ts`); a background task's notice and other agents' queued messages are not the person. A read-only query (`--status`, `--doctor`, `--help`, `--version`) does **not** count as engagement, so "what stage am I on?" answered with `--status` still qualifies as chat. The stage's own work recorded through `aidlc log` **does** count: a `log answer`, `log review` (the request or the verdict) or `log link` that recorded a row is engagement on every evidence path, so a turn that answers the stage's questions and records the review, then quits before the gate, is nudged (#2400). `aidlc-log` decides it and leaves the engine mark (`markStageWorkLogged`); the transcript path counts the call (`isStageWorkLogCall`, `stageWorkLogged`) only when its own result carries the `emitted` row and that mark is newer than the person's turn, and Copilot, whose own sequences a `log` call does not advance, reads the same mark (`engineMarkedSincePersonSpoke`) before it takes a turn as conversation. Not counted: a refused call (several tell the agent to end its turn), the read-only `log answers`, `log decision` (a logged question waits on the person, which the pending-decision carve-out already allows), a stage's own review of a stage no longer in flight (the person asked for another look at approved work), and Plan Approval and guard-recovery answers, which record through their own owners and print `recorded` rather than `emitted` (several of them end the turn). Three recorded answers write the turn-end mark instead, because the person answers next: one the agent records with `--ends-turn` because the person's reply also asked something (it answers the question and ends the turn, as the stage protocol says), a summary's Request changes with nothing said about what (the agent asks "What should change?") and the learnings question's Add a note (known by its `Question Kind: learnings-note`; the agent takes the note from the person's reply when they gave it, and otherwise asks what it should say). With Claude/Codex transcripts, terminal workspace navigation and configuration-menu dispatches through `next` also qualify, and so does a scope change through `next` (`next --scope <name>`, whose own result names `scope change`), so a scope change at an approval gate ends the turn and the person's next `/aidlc` moves on. A modifier-only `next` that `next` refuses (a depth, test-strategy, review, Guard Policy or ceremony word it does not accept, or a missing value), with or without a flag that takes no value beside it (`--resume`), qualifies on every harness, including the engine-marker and Copilot paths, because the refusal returns before any command is named. Otherwise a state-dependent modifier such as `--depth` qualifies only when its own successful dispatch result confirms the matching terminal configuration instruction. That proof requires a unique call/result ID, a later result in the same human turn, and a valid configuration response; missing, failed, duplicate, or ambiguous evidence keeps the call engaged. Each tool call is checked independently, including calls sharing one assistant message. This is **strictly gated and fail-closed**: under autonomous Construction it is read on the same evidence (a person who writes mid-run is present, and every turn of an unattended run touches the engine, so none is released; an unattended driver, `AIDLC_UNATTENDED=1`, keeps the old guard there), and missing or unreadable evidence, no human prompt found, or any remaining workflow-engaging call in the responding turn falls through to the cap-bounded block, so a conductor that engaged the workflow and then quit mid-loop is still nudged.
- **A pending Resume choice is a human wait.** `next --resume` writes a state-bound active-directive marker with `kind: "ask"` and `resume.status: "waiting"`. On the shared non-Copilot path the Stop hook reads that latch before its own `next` probe can replace the sessionless marker, and allows the turn to end while the human chooses how to resume. A state change or delivered non-`ask` directive closes the latch. Under autonomous Construction it allows the stop while a person is there; an unattended driver (`AIDLC_UNATTENDED=1`) suppresses this carve-out and continues through the bounded enforcement path.
- **An attended run ends the turn.** With a person there (no `AIDLC_UNATTENDED=1`) and Construction not autonomous, a pending directive that no other case explains allows the stop with a trace line. The record cannot tell a question the conductor asked in its own words, with nothing logged, from a mid-stage quit, and the line was wrong for the first: Kiro CLI v3 showed it as the agent speaking while it waited for the person. The question stays on screen, and the person's next message carries the work on; an agent that stopped mid-stage with nothing to ask costs them one message. The one exception is a Codex turn that left a helper running (it handed the helper work and neither waited for it nor heard back from it): Codex starts no turn when the helper finishes, so nothing would pick the work up, and the hook carries it on under the same cap. Their reply to an open gate stays on record whether or not the turn went on.
- **A step that ends the turn is a human wait.** When the engine hands the agent an `ask` (where new work goes, which plan to start it with, and the like; never a recovery ask that is the agent's own work) or a print the agent stops after (a read-only utility such as `--status`, a setting or scope change typed while the person must act next, one line for the person), or shows the approval gate again (the gate-only step at an open gate, or a `report --result awaiting-approval` that revalidates the gate already open), it writes a `turn-end` marker beside the `human-turn` marker; any other step it hands out removes it, and the Stop hook's own probe changes nothing. A setting typed while the current stage is simply running (no gate open, no plan question, no question of the stage's own waiting, no Unit walk at a summary, checkpoint or pause) is the one setting that does not end the turn: its print tells the agent to say the setter's line and re-run `next`, so the work carries on in the same turn instead of waiting for the person to say so; it carries the "The work picks up at" line only on a Unit-by-Unit walk, where the Unit's step is not the Current Stage the agent already holds; otherwise none, since nothing paused (the turn-ending print always keeps it). A scope change over running work follows the same rule, except that it names where the work picks up only when the turn ends, off a Unit-by-Unit walk, and on a stage still to do that the new scope runs (the change rebuilds the plan, skips a waiting stage the new scope does not run, and can change a walk's own steps). A scope change on finished work whose new scope runs a stage after the last one is the same: the change reopens the work at that stage, so its print tells the agent to re-run `next` and the stage runs in the same turn; the scope change keeps its own lines for the chat (as a backward jump's notice is kept), so the stage's first step says them, and its output carries them only when no chat can hold them. The review setter's line is the person's, with the way back in the harness's entry word: `Specialist reviews are off for the rest of this work. To turn them back on, say so or type /aidlc --review advisory.` The setting's own write (`config set`, or a `--guard-policy` switch typed on the /aidlc line) keeps the step already issued current, with only its state digest following the write, as set-autonomy does: a write the agent makes before that `next` is judged against the step in hand instead of refused as having no current step. While that marker is newer than the person's last message, the hook allows the turn to end before its own `next` probe (and, on Copilot, before its retained step), which would otherwise hand back the work in progress and send the agent past the question or into the next stage. A park and the finished workflow need no marker: work parked where it stands ends the turn before the probe (step 3), and on Copilot and in a Unit checkout's own park the `parked` answer ends it (step 6, including the rule that an unattended run never parks itself); the finished workflow's `done` already ends the turn (step 4).

  Workspace navigation routed through `next` also remains terminal: listing,
  creating, or switching spaces and listing or switching intents does not engage
  the workflow loop. The transcript classifier uses the shared workspace grammar
  for these calls. Intent creation and any chained workflow advance still count
  as workflow engagement; malformed or dynamic shell commands retain conservative
  classification.

  **One predicate, two evidence sources.** The question is identical on every harness; only the evidence differs.

  | Evidence | Harnesses | How it answers "zero workflow-engaging calls since the last human prompt?" |
  |---|---|---|
  | `transcript_path` on the Stop payload | Claude Code, Codex | Parse the turn history and classify each tool call with `isEngineToolCall`, correlating terminal configuration results with their originating calls; a stage-work `log` call counts when its correlated result shows the row it recorded. Highest fidelity; preferred wherever delivered. |
  | Marker mtimes | Kiro IDE, Kiro CLI, opencode | Compare `<record>/.aidlc-engine/human-turn` against `<record>/.aidlc-engine/engine-touch`. A human turn **newer** than the last engine advance is the marker spelling of the same question - but it answers it **more coarsely**; see the coverage gap below. |

  These harnesses expose no turn history to a hook at all. opencode's `session.idle` carries no transcript, and the Kiro `Stop` payload carries only `{session_id, hook_event_name, cwd}` - captured live on IDE 1.x: no transcript, no turn id. (The richer `{tool_name, tool_input, tool_response}` shape belongs to the *tool* triggers, not `Stop`. And "v1"/"v2" name the hook **registration schema**, not the payload - see [kiro-ide-hook-payload.md](kiro-ide-hook-payload.md).) So the framework writes the two facts itself on the seams that already exist: the `UserPromptSubmit` mint touches `.aidlc-engine/human-turn` alongside its `HUMAN_TURN` ledger event, and `aidlc-orchestrate` touches `.aidlc-engine/engine-touch` on every advancing `next` / `report` / `park`, as `intent create` does for the work it creates and starts, and as `aidlc-log` does after a `log answer`, `log review` or `log link` that recorded the stage's work. Markers were chosen over reading the audit ledger because **`next` emits no audit event** (the one exception is the synthetic `STAGE_STARTED` boundary that `next --single` records) and because it is a query with respect to authority: it writes no receipt, rotates no approval, and advances no stage. Its durable side effects are bookkeeping - this engine-touch marker, the gitignored continuation cursor and steering-token key, the active-directive marker - and a `next` that re-answers with the directive already issued writes none of them. The Stop-hook probe suppresses the touch as well. But a ledger-only predicate would be blind to a conductor that consulted the engine and then bailed mid-loop, which is the exact failure the forwarding loop exists to catch.

  **Coverage gap: the marker path is more permissive than the transcript path.** The two predicates agree on the read-only exemption, but not on everything. `isEngineToolCall` counts as engagement any non-read-only `aidlc-jump` / `aidlc-bolt` / `aidlc-swarm` call and the mutating `aidlc-state` verbs (`approve`, `advance`, `skip`, `set`, ...). **None of those tools touch the engine marker**: its only writers are `aidlc-orchestrate`'s three subcommands, `intent create` for the work it creates, the stage-work `log` verbs above when they recorded the stage's work, and the intent and space switches for the work they select, only when that record has no mark yet and dated before the record's last human turn (so older work with no mark, made before the markers shipped or freshly cloned, is not read as the engine's unfinished turn once a person switches to it, while a switch to the work already in hand changes nothing and its turn ends as before). So on a transcript-free harness a conductor that runs `aidlc-jump` (mutating the stage pointer, emitting audit) and then ends its turn without consulting the engine reads as *conversational* and is released, where the same turn blocks on Claude Code and Codex. Those turns were nudged before the marker path existed, so this is a genuine, if narrow, relaxation on Kiro and opencode, not merely an unimplemented nicety. Closing it means touching the marker from a seam all four tools cross (the audit-emission path, or `writeStateFile`), which widens the blast radius well past this carve-out, so it is documented rather than closed.

  **Session scope.** Both markers are per-*intent* and carry no session key, whereas the transcript predicate was inherently per-session. Two concurrent sessions on one intent (an IDE window plus a CLI run, say) can cross-talk: session B's prompt mint can make session A's engaged stop read as conversational. The window is narrow and the failure mode is a released stop rather than a wrong transition, so it is accepted for now; the Kiro payload does carry `session_id` if it is ever worth closing.

  **The probe writes nothing:** the Stop hook reads the turn's shape before it consults the engine, and when it does consult it (it runs `aidlc-orchestrate next` to learn whether work is pending) it sets `AIDLC_STOP_HOOK_PROBE=1` on its spawn, and the engine suppresses every durable side effect when it sees it, the engine-touch marker included, so a turn end never moves the evidence the next turn end reads.

  **The probe is read-only, and that includes the directive marker.** The hook reads the prepared directive off the probe's *stdout* and never reads the durable `.aidlc-engine/active-directive.json`, so the engine also suppresses that publication (and, in `continue`, the cursor advance) for any probe-marked invocation - solo and team alike. Publishing from a bare probe `next` bumped `code_generation_authority_revision` and reset the plan-approval runtime on every turn boundary, which destroyed the Plan Approval challenge minted in the same turn and deadlocked Code Generation on solo workflows (#995). The conductor's own non-probe `next` publishes normally, so forward progress is unchanged.

  Both markers live under the intent's record root beside `.aidlc-engine/stop-hook/block-count.json`, and are covered by the shipped `aidlc/spaces/*/intents/*/.aidlc-*` gitignore rule, so neither is ever committed. Both reads **fail closed**: an absent marker (a pre-upgrade workspace, or a workflow that has not advanced once since the markers shipped) is read as "no evidence", not as "the engine was never touched", so the carve-out stays inert rather than guessing. A marker whose write FAILS is deleted rather than left stale - a stale *engine* marker would be a persistent silent fail-open, since the human marker keeps advancing past it.

  **What the carve-out changes depends on whether the host acts on the block.** The `{decision: block}` contract is Claude Code's; each other host consumes it, or not, on its own terms.

  | Host | Acts on the block? | Effect of the carve-out |
  |---|---|---|
  | Claude Code, Codex | Yes — native contract | The nudge is suppressed; the turn ends clean |
  | opencode | Yes — the plugin parses the block itself and re-prompts the session with the reason | The nudge is suppressed |
  | Kiro IDE | **No.** Measured live on IDE 1.x with a probe hook: the command ran, but neither stdout nor stderr reached the agent. Kiro documents `Stop` outside the blockable set and forwards stdout only for `SessionStart` / `UserPromptSubmit` | Nothing user-visible. Only `continue-workflow.trace` and the no-progress counter are corrected; the nudge was never delivered here in the first place |
  | Kiro CLI 2.16.0 legacy/V2 | **Yes — measured live through this harness's adapter.** The host consumes `{"decision":"block","reason":"..."}`, reinjects `reason`, and fires `Stop` again after the induced continuation (two Stop invocations total) | The nudge is suppressed |
  | Kiro CLI 2.16.0 `--v3`/KAS | **Yes — measured live through its standalone `.kiro/hooks` registration.** The host consumes the same block shape and reinjects `reason`; `Stop` fired once and did not fire again after the induced continuation | The nudge is suppressed |

  So on Kiro IDE the enforcement described in this section rests on the conductor's own Stop protocol, not on the hook — which is what `aidlc-continue-workflow.json` has always declared. Treat the hook there as an audit of the forwarding loop rather than a gate on it.
> **Contrast with the run-sensors hook's advisory contract.** `aidlc-run-sensors.ts` carries an explicit *never-block* contract (it never returns `{decision: block}`, asserted by `t95` Case 7). That is *that hook's* advisory contract, not a framework-wide ban on blocking. The `Stop` hook's use of `block` for loop enforcement is a different, sanctioned contract.

---

### PreToolUse: aidlc-deliver-stage-rules.ts

**Source:** `.claude/hooks/aidlc-deliver-stage-rules.ts`
**Trigger:** Before AI-DLC subagent calls (`Task` or `Agent` on Claude; adapter equivalents on other harnesses)
**Purpose:** Preserve exact active-stage rules across the conductor-to-worker boundary

The orchestration engine already delivers substantive rules to the conductor through bounded `load-steering` chunks. This hook closes the next boundary: it resolves the dispatch stage from a valid explicit stage-file path first, then the stage on record (the stage of a run started with `--single`, which never moves `Current Stage`, as the engine's last issued step names it; otherwise the state file's `Current Stage`), and finally a unique slug mention when no stage is on record. An unknown path-shaped reference does not suppress the live-stage fallback. It reads the same active-space rule roster as the engine and appends the same text the engine delivers (each file without its HTML comment blocks) in a digest-marked bundle. Only that complete generated block counts as already delivered, so markerless copies or prose that reframes the rules do not bypass injection and retries remain idempotent. Every installed agent-roster entry except the composer participates, including plugin-owned agents; targets outside the roster pass unchanged. Independently of rule injection and agent identity, an accepted active-workflow dispatch with `run_in_background: true` best-effort appends one session-scoped ledger entry after every validation and output-size check has passed. A Claude dispatch without the flag that its PostToolUse response confirms as `async_launched` appends the entry then instead, so a launch is never counted twice. Error and size-limit rejection paths leave the ledger untouched; ledger-write failure never changes the hook's output or exit code.

Every PreToolUse dispatch the hook lets go is also recorded as `SUBAGENT_DISPATCHED` (one row per dispatch, a crew's roles as one row, `unknown` for a dispatch that names no agent), which that helper's `SUBAGENT_COMPLETED` closes; a review verdict reads them (`noReviewerFinishedSinceReview`).

Codex consumes `hookSpecificOutput.updatedInput`; the opencode adapter applies that rewrite to `output.args`. On opencode the hook leaves the rules out of a helper's start where opencode's own `instructions` list already loads every rule file of the stage (the proof `rules_held` uses, `aidlc-rules-held.ts`); a project without that include, or a rule file outside the memory folder, gets them in the start message. Claude Code gets no rewrite: its auto mode reviews the Agent call the model wrote and refuses one a hook changed after that review, so on Claude the hook prints nothing at PreToolUse and, registered on SubagentStart, prints the same bundle (for the stage on record, read as the agent starts) as `hookSpecificOutput.additionalContext`. Claude Code shows that context inline up to 10,000 characters and otherwise saves it to a file and shows the agent the first 2,000 characters and the path, without asking the agent to read it. The agent also has the project rules Claude Code loads for every agent (the active-memory copy), as the chat last loaded them (at its start, a resume, a clear or a compaction). So where the bundle would not fit (judged on UTF-8 bytes), the files the session's load record proves the chat still holds as they are now are named in one line in place of their text, and the rest (a file changed since that load, the lead's files of a team's build, a rule outside the memory folder) comes whole; a bundle that fits comes whole. Only a context still over the limit opens with one sentence telling the agent to read the whole saved file: for example in a chat with no load record, one that started with no copy or rewrote it, a fork, for an agent whose definition sets `omitClaudeMd`, or where what is not held passes the limit alone. The hook serializes the complete response before writing and refuses an oversized response with repair guidance, so a transport ceiling cannot turn it into truncated JSON. Kiro CLI exposes subagent arguments but has no rewrite channel, so its adapter validates each selected installed roster worker's project-local agent JSON (including plugin workers, excluding the composer and non-roster helpers) and resolves its full active-space memory resource before observing the proposed rewrite; a missing, malformed, stale, or non-matching preload resource blocks with guidance to repair the worker JSON and memory files, explicitly naming the plugin's hand-authored JSON for plugin workers. A preload-served incomplete brief proceeds silently, with opt-in debug logging only. A valid bundle that exceeds the rewrite limit (exit 3) proceeds with an advisory only after that preload validation succeeds, while a missing, unreadable, or invalid UTF-8 required rule still blocks with repair guidance. Kiro IDE does not register this hook because tool-argument delivery is not uniform across supported generations; its always-included active-memory steering file carries the active memory text (AI-DLC writes it from the memory files) for the conductor and delegated agents.

**The developer's plan at its start.** A Code Generation developer starting a one-target build (a Unit, or the zero-Unit build; not a parallel batch) is handed its plan, and the conductor leaves it out of the start message. On Claude Code, at SubagentStart (after the read-the-file sentence when the context is still over the limit): the two record files to read (`code-generation-plan.md` and `unit-test-instructions.md` in the target's record folder), a line when the plan ends in an earlier protocol's `## Review` section, the files-and-commands rule, then an interrupted build's progress, then the rules. Claude Code shows the first 2,000 characters of a saved context inline: the read-the-file sentence and the record files sit there, and the end of the files rule and the progress fall after it (the plan file's ticks say what is done). On Copilot and opencode the rewrite puts the whole brief (`aidlc-testing-posture.ts brief`) at the head of the start message, after one sentence saying what it is, unless the message already carries it. Codex, Kiro CLI, Kiro IDE and Cursor are unchanged: the step's plan note tells the conductor to pass the brief. With the plan-approval check switched off, Copilot and opencode get that note too: only that check refuses a start a tool left without the brief (a project's opencode adapter from before an update drops the rewrite); the rewrite adds nothing to a message that already carries it. When the files no longer hold what the approval covers, the developer is told to write nothing and say so.

---

### PreToolUse: aidlc-state-transition-guard.ts

**Source:** `.claude/hooks/aidlc-state-transition-guard.ts`
**Trigger:** Before `Bash`, `Write`, `Edit`, `MultiEdit`, or `NotebookEdit` tool calls
**Purpose:** Protect harness runtime integrity and keep a delegated agent's lifecycle and routing commands with the main session

Before fence decisions, an unconditional runtime-integrity check refuses
recognized direct and indirect tool-call routes to AIDLC hooks and runtime
records, including paths containing `.aidlc-sessions`, `.aidlc-engine/sessions`,
`.aidlc-plan-approval`, or `.aidlc-engine/gate-words` (the words the
human-turn hook keeps for a stage gate's Request Changes), session or bypass
environment assignments, inline and wrapper scripts, aliases, shell functions,
and written content. The rest of `.aidlc-engine/` is not protected this way.
A route is a concrete import, require, or execution of a hook module; a
script, comment, string, or document that merely names one is not.
It is defense in depth: hooks and tool calls run as the same user, so the
harness's permission model and the person's review of what the agent runs
remain the outer boundary; no in-repo check can provide stronger provenance
on today's harnesses.
It is not a fence: neither Guard Policy, a lowered `state-transition` fence,
nor the presence bypass disables it.
A relative target resolves from the payload's `cwd`, the directory the call
runs in, which can be a project subdirectory, and from each directory a
literal `cd`, `pushd`, `chdir`, or `Set-Location` in the command names, so
`cd .kiro && echo x > hooks/y` is read as a write to `.kiro/hooks/y`. A bare
`cd` or `chdir` (options and redirections aside) and a leading `~`, `$HOME`,
or `${HOME}` also name `$HOME`; a `~` word keeps its literal reading too,
because a quoted `~` is not expanded. The shared target parser does not model
the order of the commands, loops, functions, subshells, or pipelines, so a
write can also be read from a directory it never runs in
(`echo x > hooks/y; cd .kiro`), and a write to a path that merely looks like
a protected one under one of those directories is refused. A computed change
(`cd $X`), `cd -`, `pushd`'s stack operands (bash's `cd +1` names a directory), `pushd -n`, `~user`, a `HOME=` assignment on the same
command, and a bare `pushd`, `popd`, or `Set-Location` add nothing (a
command marked as PowerShell reads a bare `Set-Location` as its homes), and a
command run in a nested shell
(`bash -c`, a heredoc body, `find -exec`) is still judged from the payload's
`cwd`.
The harness installation,
the native entrypoints, and this repository's source trees are looked for at
that `cwd` and at the hook's project (`AIDLC_PROJECT_DIR` or
`CLAUDE_PROJECT_DIR` when set, else the hook process's directory), so a shell
in `src/` writing `../.kiro/hooks/x` is still refused.
Wrapper inspection reads existing script files up to 1 MiB and skips unreadable
files and the harness installation, whose shipped tools legitimately import
hook helpers.
The written-content check also exempts the harness installation and this
repository's `core/`, `harness/`, `tests/`, and `docs/` trees when
`scripts/package.ts` exists at the project root; protected runtime record paths
remain refused even there.
Conductor writes to `<record>/.aidlc-engine/reviewer-dispatch.json` and
ordinary workflow documents remain available.

The same unconditional check protects the audit trail. Every row under
`aidlc/spaces/<space>/intents/<record>/audit/` (and the bare space shard
directory `aidlc/spaces/<space>/intents/audit/`, plus the same layout inside a
worktree mirror) is appended by an owning tool or hook, so a `Write`, `Edit`,
`MultiEdit`, or `NotebookEdit` whose target is inside one of those directories,
or a shell command whose extracted write target is (an output redirection,
`tee`, `sed -i`, `cp`, `mv`, `rm`, `touch`, `mkdir`, `dd of=`, and the
PowerShell content and item cmdlets the shared target parser knows, including
inside `bash -c` and `$(...)` bodies), is refused with exit 2 and one
sentence naming the routes to use instead: `engine log decision` and
`engine log answer` for a question and its response, `engine audit append-raw`
for a free-form note, `engine orchestrate report` for a gate, followed by the
target that matched. The match is
anchored on the workspace layout, so a project's own `src/audit/` is untouched,
and it is case-insensitive across both separators, so `C:\...\Audit\` spellings
classify like POSIX ones. Reads (`cat`, `grep`, `ls`, `Read`, a redirect to
`/tmp`) produce no write target and pass; so do the framework's own commands,
which write through their own process. For the audit trail
the parser's gaps fail closed: a write whose target word it cannot place (a
`$VAR` path or a glob, a relative path after a `cd` or `pushd` earlier in the
command, or any write in a command that spells a backslash `\audit\` path,
which a PowerShell host would resolve) is refused whenever the word names an
`audit` directory, so `cd <record> && ... >> audit/<shard>.md` cannot forge a
`HUMAN_TURN` row. A script the model writes is read as text before it ever
runs, so there a word it cannot place is refused only when it names the
trail's own layout (`aidlc/spaces/<space>/intents/<record>/audit/`); a
backslash `\audit\` spelling and a relative `audit/` word after a `cd` it
cannot decide still fail closed. A deploy helper that copies a report into a
bucket's `audit/` prefix, or tees a log inside an `audit` folder while another
path in it cannot be placed, passes, and its text is read again as a command
when it runs. Before any of this the command's
backslash-newline continuations are joined, as the shell joins them. Literal
assignments are dequoted by the shell's rules and expanded over every value the
command gives a variable, and relative words are resolved against every
directory a literal `cd` could leave the shell in; each result is checked
against the anchored path, so a project's own `src/audit/` stays writable. A
word that still cannot be decided (a computed assignment or a command
substitution such as `$(printf au)dit`) is refused when the command names an
`audit` folder in any quoting (`x/audit`, `audit/x`; not `npm audit` or
`audit-service`), or reaches into `aidlc/spaces/`, or already runs inside that
tree. The folders the shell stands in and above are the person's own path, so a
project under a folder named audit does not count. Any other
unresolvable write keeps the fail-open treatment the runtime-record check gives
such targets. This is a guardrail against prose-driven and casual writes, not a
boundary against a model that runs arbitrary code: evidence the hooks can
write, a model's shell can write too. A command
substitution in the file name is inspected and its output treated as an opaque
name inside the literal directory, so `>> <record>/audit/$(cat .aidlc-clone-id).md`
is refused. The plan-approval guard runs the
identical check first on every call it receives, so the protection also reaches
harnesses that route file writes only to that hook: Claude (both hooks, every
matched tool), Codex (`Bash` through the state-transition guard; `apply_patch`
fanned out per touched file through the plan-approval guard), Copilot and
opencode (`Bash` through both; `Write`/`Edit`/`apply_patch` through the
plan-approval guard), Cursor (every mutation tool through both), Kiro CLI
(`execute_bash` through both; `fs_write` through the plan-approval guard), and
Kiro IDE (every write and shell call it forwards through both). On Kiro IDE a
call whose input the adapter cannot read, such as an argument-less payload, is
refused before either guard runs (see the review freeze's Kiro IDE entry).

Direct `aidlc-state.ts` lifecycle verbs (`ENGINE_OWNED_STATE_TRANSITIONS` in
`aidlc-lib.ts`) are refused by the state CLI itself, not by this guard: a verb
run without the engine's owner marker exits 1 with a redirecting reason,
whatever spelling ran it (the tool script, the dispatcher, the native binary, a
wrapper shell), so this guard does not read the command for it. The conductor
uses `aidlc-orchestrate.ts report` for gate and completion outcomes,
`aidlc-orchestrate.ts park` for parking, and `next`/jump flows for routing.
Read-only state queries and specialized recovery/configuration verbs remain
available.
The state CLI honours the `state-transition` switch: a lowered `state-transition` fence lets
the direct command run, reports the stand-aside on stderr so stdout stays JSON,
and records `GUARD_STOOD_ASIDE`, so the advertised switch unblocks the command it
names.

When a harness supplies a correlated delegated-agent identity, the same guard
also refuses conductor-only entrypoints from reviewers, leads, and support
agents: orchestrator `next`/`report`/`park`, mutating state verbs including
`unpark`, the construction setters and the `unit` receipts, jump execution,
workflow routing/configuration mutations, project reclassification, plugin
selection and sync (a bare selection query stays open), upgrade, the team Unit
commands that claim, publish, pin, gate, land, or release a Unit, the lead's
sign-off setting (`unit lead-sign-off`), Bolt and swarm
lifecycle and checkpoint decisions (swarm `check`, which runs the approved tests
and records nothing, stays open to a worker and a reviewer), question, review, and pipeline-link
receipts, learnings persistence, runtime fragment fork and merge, audit fork and
merge, purging a Bolt's parked worktree, and the Code Generation boundary and plan-approval
fingerprint. It reads a script's verb
also after `--flag value` pairs placed before it (for testing-posture, the first
of its verbs anywhere), and an `aidlc` command past the dispatcher's global
flags (`--json`, `--quiet`, ...), which the dispatcher drops before routing. Delegated agents retain ordinary shell
access for artifact work, builds, validation, and read-only state inspection;
they return their result to the main conductor, which alone owns workflow
lifecycle and gates. The guard also refuses a delegate `aidlc-machine-config.ts`
and `aidlc system config global` whole.
On Claude Code a session started under a named agent (`--agent`, a background
session) carries that agent's name in `agent_type` on its own calls too; a call
with no `agent_id` whose `session_id` is the hook's `CLAUDE_CODE_SESSION_ID` is
that session's own and passes as the main session's, while its subagents' calls
carry `agent_id` and stay a delegate's (`delegatedAgentOf`, measured on 2.1.312).
Kiro IDE and Kiro CLI v3 supply no such identity: a delegated agent's own calls
reach the hook with the conductor's session and no agent name (measured on Kiro
IDE 1.2.4), so there the guard applies the conductor's rules to them. The
kiro-ide row instead gives each delegated persona its own shell deny
(`harness/kiro-ide/delegate-shell-deny.ts`): it denies the conductor's command
allow and excludes only the script verbs the guard admits a delegate
(`delegateAdmittedVerbs`: reads and the work a persona is dispatched to do; the
Bolt worktree create, merge, discard and restore for pipeline-deploy only, a
role limit the guard itself does not apply where a call names its agent)
and the workspace query forms the workspace parser recognises, each where the
guard does not refuse it, so a verb no one classified stays denied there. That rule does not follow the fence switch.
It ships split into one rule per command its excludes name, behind a rule that
denies the rest of the allow, because Kiro compiles each rule's excludes into one
Cedar condition chain and its bundled evaluator traps on a long one, leaving the
chat asking before every command (`t148` pins the length).

The command-position parser recursively normalizes recognized execution
wrappers (`command`, `exec`, `time`, `env`, `nice`, and `nohup`) before applying
that boundary, including nested wrappers. Literal `eval` payloads are inspected
recursively and simple harmless commands remain available; an `eval` payload
containing shell expansion or escape syntax is refused because the hook cannot
determine the resulting command before execution. Unsupported platform-specific
wrapper options and `env -S` expansion syntax fail closed for the same reason.

---

### PreToolUse: aidlc-reviewer-scope.ts

**Source:** `.claude/hooks/aidlc-reviewer-scope.ts`
**Trigger:** Before file/search/shell tool calls (`Read`, `NotebookRead`, `Edit`, `MultiEdit`, `Write`, `NotebookEdit`, `LS`, `Glob`, `Grep`, or `Bash`; matcher: `"Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|LS|Glob|Grep|Bash"`)
**Purpose:** Enforce the per-unit reviewer read-scope bound (stage-protocol-reviewer-unit.md) deterministically

This is one of the framework's six flow-altering hooks and one of its five `PreToolUse` controls. The reviewer-module prose bound says a reviewer dispatched for one unit must not read sibling units' `construction/<other-unit>/` content through any tool — field transcripts showed a diligent reviewer bypassing the prose with recursive greps carrying cross-unit globs (`construction/*/*/*.md`), growing per-unit review cost superlinearly with unit count. Per the framework's layering (determinism belongs in tools and hooks), this hook makes the bound self-enforcing.

**How it learns the dispatch.** The conductor writes `<record>/.aidlc-engine/reviewer-dispatch.json` at §12a step 1 (per-unit stages, and each unit reviewed under an `invoke-swarm`) - `{reviewer, stage, unit, exempt[]}`, where `exempt` carries the resolved `consumes` contract paths, the stage file, the Q&A file, and (when the current unit's design explicitly names an integration point) that one owning sibling file. The engine removes the record when `aidlc-log.ts review --verdict` records the verdict (step 3), so the conductor never deletes it. Under a swarm the record still lives in the main workspace's intent record, where the hook looks; the reviewer's worktree paths are judged by their `construction/<unit>/` tokens. The record is the enforcement window; a record older than 6 hours is an orphan from a crashed review, ignored and janitored.

**Identity.** Claude Code and Codex deliver the active subagent's name as `agent_type` on the hook payload (absent on main-session calls), so the hook enforces only when `agent_type` equals the record's `reviewer`. The Kiro CLI registers the hook inside the three reviewer agents' own JSON configs, and each registration passes that reviewer name to the adapter as `agent_type`. Kiro's agent-v1 matcher is a glob over the tool's canonical name and alias, not a regular-expression evaluator. The configs therefore keep one literal `fs_read` selector for the live-proven `read`/`fs_read` alias family and one literal `fs_write` selector for the live-proven `write`/`fs_write` family. Edit and append are `fs_write` command modes on this runtime, so separate `str_replace` or `fs_append` registrations would be redundant. Kiro IDE ships no registration: tool inputs are not uniformly available across its supported generations (the captured PostToolUse write/shell inputs are empty; later 1.x builds populate some PreToolUse and delegation inputs - see `kiro-ide-hook-payload.md`), so the framework cannot depend on a stable pre-tool identity/target contract there and the read-scope bound in `stage-protocol-reviewer-unit.md` governs on that harness.

**Decision.** The matcher (`evaluateReviewerScope`, an exported pure function pinned by `t220`) scans path fields and command/pattern text for `construction/<seg>` tokens: the dispatched unit passes, a wildcard or bare sweep root blocks, and a concrete sibling blocks unless the full token exactly matches an exempt entry's `construction/` suffix. A grep of the current unit, the shared inception contracts, and validation-tool runs are never touched. Blocks emit a `REVIEWER_SCOPE_BLOCKED` audit row (Tool, Target, Stage, Unit) and signal via **exit 2 + a redirecting stderr reason** — the harness PreToolUse reject contract — that names the scope and points the reviewer back to the passed contracts.

A search or listing root that holds the record's `construction/` folder (the project folder, the record, the space) is refused for where it starts (the verdict's `above`): its reason says so and names the unit's folder and, for a root inside the project folder, up to 12 of its subfolders (`startsBelow`), each asked of `evaluateReviewerScope` before it is named.

**Reviewer read-scope failure behavior.** No record, a stale or malformed record, a non-reviewer agent, an unknown tool, malformed stdin, or any internal error allows the reviewer read-scope call; a reviewer-agent sighting touching `construction/` paths with no dispatch record records an advisory drop for `--doctor` only while a digest-valid active directive is a per-unit `run-stage` (or a live `invoke-swarm`) - when `stage-protocol-reviewer-unit.md` owed the record. A single-stage review, or a missing/stale marker, stays silent rather than asserting an omission. The deterministic off-switch `AIDLC_DISABLE_REVIEWER_SCOPE_HOOK=1` disables this reviewer read-scope enforcement. A valid claimed-checkout stamp is handled first, and cross-unit writes remain refused under every policy word, per-work fence setting, and reviewer-scope environment switch.

**One writer per contribution file (#929).** A support agent's contribution file (`<stage dir>/contributions/<agent-slug>.md`) takes its path from the agent's slug alone, so a second dispatch of the same agent for the same stage would land on the first one's file. The hook records which dispatch last wrote each contribution file in the selected record, by the host's per-dispatch `agent_id` (`aidlc-contribution-claims.ts`, ledger `aidlc/.aidlc-engine/sessions/contribution-writers.json`). A `Write`, `Edit`, `MultiEdit`, `NotebookEdit` or shell write (redirection, mutation command, `apply_patch`) to that file from another `agent_id` goes only when the audit shows it was sent after that writer finished: a `SUBAGENT_COMPLETED` row with the writer's `Agent ID`, then a `SUBAGENT_DISPATCHED` row naming the agent. That is a mob round 2, or a retry once the first ended. A quit or a crash sends no completion, so the writer's chat ending, starting or resuming after its last write (a `SESSION_ENDED`, `SESSION_STARTED` or `SESSION_RESUMED` row whose `Session` is the chat that sent the writer, which the ledger keeps from the call's `session_id`) counts as the writer finishing too. A new prompt in the same chat does not by itself: a helper sent in the background works on after an interrupt. But a helper the host or the agent ended leaves no completion, so while the writer has none, the write goes when the person's latest message in that chat still stands and the agent was sent again after it, and only after the writer's last write (`sentAgainOnTurn`); it leaves `ASKED_CHANGE_ALLOWED` with that message and their words. Otherwise it is refused (exit 2, `REVIEWER_SCOPE_BLOCKED` with `Reason: contribution-writer`), whether the writer has not reported back or returned after the duplicate was sent. The record cannot order the two, and the write goes, when the writer has no finish on record and wrote nothing for 2 hours (a dispatch that died), when the audit holds no dispatch of the agent at all, or when the file is gone. Claude Code and Codex carry `agent_id` on a helper's calls; a call without one (the main chat, Kiro, Cursor, opencode, Copilot) is neither recorded nor refused. A ledger that cannot be read or locked lets the write go, and so does a shell write the parser cannot see (an interpreter's own file write). `AIDLC_DISABLE_ENSEMBLE_EVIDENCE=1` turns this check off. Under Guard Policy `off`, unless `guard.reviewer-scope on` raises it, it stands aside and leaves a `GUARD_STOOD_ASIDE` row (`decideFence`, as the reviewer read scope asks it); `relaxed`, `guard.reviewer-scope off` and `AIDLC_DISABLE_REVIEWER_SCOPE_HOOK` do not lower it.

**Kiro (KAS layout: kiro-ide).** Kiro's hook payloads carry no agent identity, so this hook has no registration on Kiro IDE or the Kiro CLI v3 engine. The Unit review request (`aidlc-log.ts review --unit`, `prepareReviewCopy` in `aidlc-kiro-review-copy.ts`) instead writes `.kiro/agents/aidlc-scoped-review-<first 12 hex of the request id>.md`: the installed reviewer with an `fs_read` deny on `aidlc/spaces/*/intents/*/construction/**` and `.aidlc/worktrees/*/aidlc/spaces/*/intents/*/construction/**`, excluding only the Unit's own folder in this intent's record (`aidlc/spaces/<space>/intents/<intent>/construction/<unit>`), and returns its name as `dispatchAgent`. Unlike the record's `exempt` list here, the copy grants no other Unit's file; the reviewer notes a named integration point as a finding. Kiro enforces a delegated agent's own deny on reads in every path form and filters search results (Kiro CLI 2.31.0, Kiro IDE 1.3.0); shell reads stay an approval prompt. The completion Kiro reports under the copy's name is recorded under the request's reviewer (`Dispatch Agent` beside it, `aidlc-log-subagent.ts`), a dispatch Kiro answers with `Agent '<name>' not found in registry` records no completion, and the verdict deletes the copy. `sweepReviewCopies` (at each review request and verdict, and at the session start) also deletes a copy whose review is over without a verdict: after the request's latest row the ledger records its `REVIEW_COMPLETED`, a request that replaces it (`reviewRequestReplaces`), an approval of the Unit (`unitGateStatus` as it stood at that approval, so a later reopen does not keep the copy; it also reads another clone's rows of that second, whose order against the approval is not known) or of the whole stage (`gateEventMatchesUnit`, with no `Checkpoint`: a side-by-side batch's approval names its Units); a main-workflow request reads no row of an isolated stage run, and an isolated run's copy goes with its verdict or replacement only. A row retires a copy only when it is definitely after the request's latest rows. The request itself stays open, so a later verdict is still recorded. Nothing else retires a copy: one of a review sent back (Request Changes, a jump back) stays until one of those rows. It reads the record of the command or chat, under that record's audit lock, and keeps every copy when that record is not the one the engine reads for the folder, when its ledger cannot be read whole, or when the ledger does not name the copy's request. No copy is written for a swarm Unit's worktree, or while this check stands aside (Guard Policy `off`, the default of every plan but enterprise; `guard.reviewer-scope off`; `AIDLC_DISABLE_REVIEWER_SCOPE_HOOK=1`); one AI-DLC could not write (no `permissions.rules` list in the installed reviewer; a space, intent or unit name that is not a plain name; no resolvable intent record) leaves a `reviewer-scope` drop line and a `change_notices` line saying the review runs without the check. A copy carries the permissions of the moment it was written, so turning the check off applies from the next Unit review. The copy's patterns are Kiro's globs, not this matcher, and whether Kiro matches a path written in another letter case was not measured.

### Plan-Approval Guard Hook

**Source:** `.claude/hooks/aidlc-plan-approval-guard.ts`
**Trigger:** Before developer-agent dispatches and mutation-capable file, patch, and shell calls
**Purpose:** Enforce Code Generation's plan-before-generation ordering (stage Steps 2-4) deterministically

**AI-DLC's own commands.** A direct, unwrapped invocation of the installed engine passes this guard whatever its verb: the native `aidlc` (or, where the shell keeps Windows paths as written, the installed launcher or active executable by path), or Bun running `aidlc.ts` or an `aidlc-<route>.ts` that is a real file under this harness's tools directory, with no symlink in its path, no wrapper (`env`, `sudo`, `xargs`), no data-driven argument, no changed executable resolution (`PATH=`, also by an `export` on the line), no preloaded code (`-r`, `--preload`), and no redirection into a file. On a line that names no file it writes it is judged for itself, never for another command there: read whole, the line passes with it as it does without it (`cat notes.md; node --version; aidlc engine status`). The engine judges its own verbs: generation start refuses itself without the person's receipt-backed approval, `swarm prepare` binds each Unit's worktree to the receipt, a gate approval needs the person's own reply, `log answer --checkpoint plan-approval` is refused while the engine's own question is open, `report` and `state unit complete` hold a Code Generation completion while its plan waits ([State Machine](12-state-machine.md#stage-machine)), and the state tool refuses direct state transitions itself. A few verbs keep a condition here, because their own tool does not judge it: a recorded switch that turns a check off (`config flags --bypass <switch>`, in any spelling) passes only once a person has asked since the last decision (a `HUMAN_TURN` no decision has used yet), because its setter never refuses and the next tool call would pass under the switch; turning a check back on (`--clear-bypass`) passes at any point. A jump (`jump execute` or `jump reopen`) waits for the person's move, because the jump tool checks no pick and no person: the restart they picked at the engine's recovery question, in the exact spelling its resolution returned, or a jump they asked for since the last decision, unless the engine's last step was superseded, or is its Code Generation recovery question and the jump is a restart or Unit reopen it offers, or not the choice the person just picked there (the report that opens the Code Generation gate writes no step, so a jump the person asks for at the open gate passes on the first ask, and so does one to a stage the recovery question did not offer; Copilot's adapter supersedes the step after every print, so there a `jump execute`, or the `jump reopen` it printed, to the stage the agent's own settled `next --stage` claimed on the current state passes too (one Unit's reopen, and after `next --stage <stage> --unit <unit>` only that Unit's; every reached Unit's after `--every-unit`; the person's change, `--via change`, only after `--change`), and so does the jump a print names as its own step, run as printed on the state it was printed on (the re-entry Redo's `jump execute --direction redo`, or a Unit's `jump reopen --via redo`); a reopen with no such claim is told the `next --stage` that prints it). Work that finished at Code Generation keeps Current Stage there, so `next --stage` leaves every jump to this door, and the human-turn hook keeps the person's messages beside that finished record, not on it: a `jump execute` they asked for in this chat since the work finished passes, with no step before or after the finish holding it back, so their redo of Code Generation runs and its plan question is asked as for any redo. So does a Unit's `jump reopen` there: on work built Unit by Unit it puts the work back to Running for that Unit, and that Unit's plan question is asked. The backward `jump execute` that `next` names to a stage the person put back on the plan after the work had just passed over it (the add recorded since the current stage started, with nothing of that stage written yet) passes too: it is their add carried out, and it leaves Code Generation before anything is built. Two `config` forms keep a condition too, because the config command has no other owner for them: a release fetched or applied (`--download`, `--release-base-url`, `--ca-bundle`, `--from` outside `config models`, or a top-level `config` setup run other than `--help` and `--statusline`, such as the refresh doctor names for a tree that is behind), which replaces the engine itself, and `--kiro-workflows on`, `--kiro-cli-workflows on`, `--sensor-timeout-ms`, `--plugins` and `config project --reset`, which can take a check away or change the stations, pass while a plan waits once a person has spoken since the last decision (their "update AI-DLC" is that; an approval does not use the turn up), never on an unattended run. Native `aidlc update` is not a `config` form and passes as AI-DLC's own command. A dynamic command that names AI-DLC (a variable, a substitution, a backtick) stays opaque and keeps the build's verdict; it names AI-DLC when it names a tools script (`aidlc.ts`, `aidlc-<route>.ts`), runs the launcher (`aidlc`, `aidlc.exe`, `aidlc.cmd`, `aidlc.ps1`) as a command or in a substitution, or mentions `aidlc` and runs a program held in a variable (`$x ...`) or hands text to a shell or evaluator (`eval`, `sh`, `bun -e`), so a read of the record folder through a variable (`R=aidlc; cat "$R/spaces/.../aidlc-state.md"`) is judged as any other dynamic command. Descriptor redirection such as `2>&1` remains available.

The redo `jump execute` that `next` names to run Reverse Engineering, which the person put back on the plan behind the cursor before Construction started (Code Generation only just entered, nothing of it written), passes too, by the same check `next` prints it from: it is their change carried out, it leaves the finished stages and Code Generation as they are, and the work comes back to Code Generation after it.

**A Code Generation run on its own with no work.** With no work selected,
`next --stage code-generation --single` records the run's start in the space's
own record, and its plan question is the open step there, bound to the empty
state the run's steps are issued on (`runStateContent`): the person's reply and
the choice the agent records are taken as inside work, `PLAN_APPROVAL_RECORDED`
lands beside that start, and the approved plan builds. The hook itself passes
every call while there is no workflow state, as before; the run's
`report --single` still waits for the approved plan.

**A claimed Unit that is done.** In a checkout claimed for a team Unit, once
every stage of the Unit is settled and approved, `next` first offers to publish
it (`ask_type: team-handover`, with the Unit in its `unit` field), then answers
the `notice` that the Unit is complete and approved there, with the Unit in its
`unit` field. Either is the step on record on every harness, at the stage of the
step it follows, so
Code Generation is not the step in that checkout any more, though Current Stage
stays on it (`codeGenerationStepOnRecord`, which `next --stage` reads too): the
Unit's own commit, in any spelling, and every file change pass this hook as
they do once a workflow's walk is past Code Generation. A developer handoff that names a
plan is still judged, and a system package install nobody asked for still waits
for the person, as at every stage. When the notice goes out of date (a
compaction), the refusal names `next`, which records it again.

**Where nothing is built at Code Generation.** Two places build nothing while
Current Stage reads Code Generation: a Unit's build whose Code Generation is
approved (open only for its push), and the lead's project while it waits on its
Units, where `next` has nothing to build and the board is its step. With
the board, `next` records the Units that wait and their teams, bound to the state
it leaves (`leadWaitsOnTeams`); a Unit command that can give the lead's project a
Unit to build or count one merged (`assign` in every form, `merged`,
`sign-off`, `release`, `lead-here`) ends that record, and the next `next`
decides again. In both places what the person asks for runs when their turn
stands with no decision after it (their own request, or their go-ahead after the
refusal), never on an unattended run, and leaves `ASKED_CHANGE_ALLOWED` with the
call, that message and their words. In a Unit's build a change the person asked
for in the reply that approved its code runs the same way once the agent names
that message with `aidlc engine log change --message <id>`
(`UNIT_CHANGE_REQUESTED`), until their next decision, as a system install asked
for in an approval does; the approval's own return names that step first. The
agent's own change waits for their word, under every Guard Policy. In a Unit's
build its refusal names that step with the messages that can stand behind it,
or, when none can, says in one sentence of theirs that the Unit's code changes
only when they ask; at the lead's project it is one sentence of theirs that
names no step: which Units wait on a build elsewhere or for a take, that nothing is
built there meanwhile, and that the files there change only when they ask. At
the lead's project a developer handoff keeps that refusal, and AI-DLC's own
command in a spelling the reading refused or could not see keeps the refusal
that names `next` on its own.

**Work that finished at Code Generation.** When Code Generation was the last stage that ran (the stages after it
skipped), the finished work keeps Current Stage on it, but its walk is over: an edit, a shell command or the
developer passes this hook under every Guard Policy, whoever asked for it, as once a workflow's walk is past Code
Generation, where a developer handoff that names a plan is still judged. A system package install nobody asked for
still waits for the person, as at every stage and on all finished work, completed or archived. AI-DLC's own commands
this hook holds keep their own conditions, and so does a line it cannot read that names AI-DLC (`eval` or `sh -c`
around a jump, as a tools script or as `aidlc`). Each reads the person's message kept since the finish ([State Machine](12-state-machine.md),
`HUMAN_TURN`): a jump passes as their move (above), so the agent's own redo, with no message of theirs since the
work finished, is refused; a check turned off or a `config` form that waits for them passes once they asked, as on
running work, where the message that gave the finishing approval can still stand for one request in its own chat.
What it holds there because nobody asked is refused with one plain line, that it runs once the person asks for it
in this chat; the line names no `next`, which on finished work only says the work is done. Nobody asked means no
message of theirs with no decision after it, so the approval that finished the work is no ask; a held command
with another command beside it on its line (a pipe, a second command), or on a line it cannot read, keeps its own
refusal. Archived work is judged as before, and a Code
Generation run on its own opened over the finished work is live work, whose build is judged as that run's.

**What the plan never governs.** At any point of Code Generation, under every
Guard Policy and whatever the current step (the plan being written, the engine's
plan question open, the rules still arriving, a swarm batch, a step gone out of
date, an approved plan whose Testing Contract was edited), three kinds of call pass
without a word: a shell command that names no file it writes and is not AI-DLC's
own (a read such as `sed -n` or `find`, a scan, a test run, `python script.py`),
a file-tool or shell write whose every target is outside the project (the
path as written and the real path of its deepest existing folder both lie
outside the project; a link from outside into the project counts as inside,
and a write into the project spelled another way, such as a Windows 8.3 short
name or a linked parent folder, is judged as one in the project's own spelling;
a repo `repos.json` or `repos.local.json` maps to a path of its own counts as
the project wherever it sits, so a build writing into it waits for its plan as
one writing into a repo inside the workspace does),
and on the kiro-ide row a call to one of the person's MCP servers (the Kiro
adapter marks it `aidlc_external_tool: "mcp"`; Kiro's own approval card and the
person's Kiro settings decide whether it runs).
The guard keeps the build to the plan the person approved; it is a guardrail,
not a sandbox. A program the agent runs (a test run, a build, `python
script.py`) passes it by design, and whether that program may run at all is for
the host tool's permission prompt and the person's own settings.
A command the guard cannot read whole keeps the build's verdict: one with
whitespace, a line continuation or an escaped operator outside quotes (`\>`,
`\&`; a `\|` inside them is text, as in `grep 'a\|b'`) the lexer does not decode, one that can hide a command or a write target (a variable, a
`$(...)`, `<(...)` or backtick substitution, a changed `PATH`), one that hands text to a
shell or evaluator (`bash -c`, `sh -c`, `eval`, `source`, `pwsh`, a shell
script run by name such as `./run.sh` or `deploy.ps1`, or a runtime given its
program on the command line such as `bun -e` or `python -c`), a read command
that starts another program (`startsProgram`) or writes a file through an
option (`writesThroughOption`), or a PowerShell command it cannot read as plain
PowerShell. The read commands that start another program are ripgrep with
`--pre`, `--pre-glob`, `--hostname-bin` or `-z`/`--search-zip`, sort with
`--compress-program`, file with `-z`/`--uncompress` or
`-Z`/`--uncompress-noreport`, `git grep` with `-O`/`--open-files-in-pager`, and
a read subcommand of git handed a program through `-c` or `--config-env` (an
external diff or diff driver, a file-system monitor, a hook, a content filter,
a signature program, or another config file; any other setting, such as `-c
core.quotePath=false`, is a read), in any shortened spelling the command
accepts; a word that is another option's value is not an option (`rg --regexp
--pre` searches for the text `--pre`). A variable set
on the command line counts the same way: `RIPGREP_CONFIG_PATH` before ripgrep
(a config file's lines are options), `GIT_EXTERNAL_DIFF` or `GIT_CONFIG_COUNT`,
`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` or `GIT_CONFIG_PARAMETERS` before a
read subcommand of git, and `LESSOPEN` or `LESSCLOSE` before `more`. The
options that write a file are sort's `-o`/`--output`, uniq's second operand,
file's `-C`/`--compile` and git's `--output`. What the person's own git
configuration or environment already names stays theirs (`git diff --ext-diff`
runs only a driver their configuration defines), and a pager, or a command
handed to one (`more '+!cmd'`), never starts without a terminal. A heredoc that only `cat` or `tee`
reads (`cat > <file> <<'EOF'`, `tee <file> <<'EOF'`), with a quoted delimiter or
a body the shell does not expand, is data: its write is judged as the same
write by a plain redirect (`heredocReading` in review-freeze-command.ts, the
span from `heredocAt` there, which runtime integrity reads too); any other
heredoc, and one the reading is not sure of, is read as before. Codex's
`apply_patch` (and `applypatch`) run in the shell with its patch in the command,
in a heredoc or as its one operand, writes the files its patch names
(`patchTargets`, the one reader of the patch grammar, which the Codex, Copilot
and opencode adapters use for their own apply_patch tool too); one fed its patch
after it starts writes files no hook can see, so while the plan waits it is
refused as a command that could not be read, with one more sentence naming the
heredoc form. Codex's binary run in that patch mode itself (`codex
--codex-run-as-apply-patch <patch>`, which is what its `apply_patch` command runs,
and what an agent on Windows runs because `apply_patch.bat` cannot take a
multi-line patch) is the same apply_patch on every platform: a patch in the
command writes the files it names, and one the reader cannot see (`$patch`, a
substitution) gets the same refusal and sentence. For Codex on Windows the sentence
also says the heredoc form works there: Codex applies it itself, before PowerShell
reads it. A patch heredoc the reading keeps as written (a
glob or a bracket on its line, a subshell, a redirect of its input, no closing
line) is refused the same way, with no added sentence. A line that starts with `cd <folder>`
joined to the rest by `&&`, `;` or a newline (and, in a line read as plain
PowerShell, joined by `;`, also `Set-Location`, `sl`, `chdir`, `pushd` or
`Push-Location`) is read as the rest of
the line run from that folder when the folder is certain: one absolute path with
no glob, `.` or `..`, naming a folder that exists and, on Windows, on the drive
the shell is on, Git Bash's `/c/...` read as `C:\...` outside PowerShell
(`leadingDirectoryChange` in review-freeze-command.ts). A later `cd` is
not followed: a write on the line is read from the starting folder and from every
folder the line names. A tools script named by a relative path
(`bun .claude/tools/...`) is AI-DLC's own when the path is the installed file from
the folder the line starts in. On a line that names no file it writes, and where
every `cd` on it is certain in that way (`certainMoves`), a later `cd` is a read, and
after one to the project's own folder such a path counts too: with no `..` in it, it is then the
installed file from the project, and that file or none from the folder the line was
typed in, from the one its first `cd` leads to and from each folder the line names
as written, which is where PowerShell takes Git Bash's `/c/x`. After any other `cd`
that leaves the current folder it waits with the build. The native `aidlc`, or a
tools script by its full path, is the same command from any folder.
When a command that waits is a `next` that carries the person's words in
`--request-file`, the refusal names that `next` on its own, with its own
arguments, in place of a bare `next`, so the words go with it. The build waits
as before: the developer, and a write to a file the plan
names or to code inside the project.

**While the engine's Plan Approval question is open.** Only the build waits for
the person's reply: dispatching the developer, and a write to a file the waiting
plans name or to code inside the project. A plan names every path-like word in
it and its test instructions (the Summary's Touches line, the steps, the test
command): a named folder covers what is under it, and a bare file name covers
that name anywhere. What else the person asks for runs at once, the same under
every Guard Policy: a shell command that names no file it writes (a commit, an
install, a test run), a file-tool or shell write to any other file in the
project outside `aidlc/` and the harness folder, reached through no symlink,
AI-DLC's own commands and records (above and below), and a call to one of the
person's MCP servers (above). A shell command the guard cannot read whole
(`eval "$STEP"`, `sh -c "$STEP"`) runs the same way when it names no file it writes,
or only files in the project that the plans do not hold (outside `aidlc/` and the
harness folder, through no symlink), and AI-DLC's own command is not on it: a write
inside it is not seen, and the plan question still comes before the build starts. When the plans name no
path at all, only a Markdown or plain-text document (`.md`, `.markdown`, `.txt`,
`.rst`, `.adoc`) is beside the build. The conductor does what was asked and says
"Done. The code plan still waits for your approval." A refused
write or command gets that wait in the person's own sentence, with one exception:
a line the guard takes for AI-DLC's own command and holds for how it is written, with no
write the plans hold. Where it could not be read, it is told that, with the way a read
gets through. Where AI-DLC's command does stand on it, by name or by its tool's path (in a
wrapper, from a copy of the tools), it is told to run that command on its own. Once the
person's approval is on record, a write made together with the `next` that carries it out goes
through the same way, and so does a write made while the plan is written and its
question not yet asked: a file-tool or shell write to a file the plan on disk
does not name (before any plan is written, only a document). Work parked at
Code Generation is not being built either: while it is parked where it stands
(`parkedWhereItStands`, the engine's own reading of the park), only the build
waits for the resume, the same under every Guard Policy. A park the person asked
for (`Parked By: person`, `parkedByThePerson`) is theirs: the developer and
AI-DLC's own commands the admission holds wait, a shell line naming AI-DLC that
the guard cannot read keeps its verdict, and every other write or shell command
they ask for runs, a file the plans name included, as at a stage that is not
Code Generation (the runtime records above stay the harness's). Any other park,
the conductor's own or one recorded with no Parked By, also holds a write to a
file named by the stage-level plan or by the plan of a Unit whose Code
Generation is not recorded complete, and before any plan is written lets only a
document through. Where the team locked Guard Policy to strict in its memory
(`memoryStrictHoldsGuardPolicy`), the person's park lets through nothing more
than any other park, and where such a write meets the refusal that would name
`next` (no build step on record), that refusal says where the lock is instead
(`fenceSwitchSentence`); a refusal that names the person's own step keeps its
words. The plan's own
files are AI-DLC's records: the conductor can write the asked plan's plan and
test instructions for what the person asked with their answer ("approve, but add
a test for the empty cart") and then run `next`. An approval is taken only for the
plan as it stood at the person's last reply: the human-turn hook keeps the plan's
fingerprint with each reply it keeps, and a reply without one (kept by an earlier
release, or while that plan could not be read) stands for the plan as the question
showed it and for no other, so a changed one is asked about once. One exception: while the person is editing the plan files
themselves (they answered "I'll edit the files"), the asked plans' own plan and
test-instruction files are theirs, and a write to one is refused with the
sentence that says so until they say they are done. Once they reply about one
plan, the refusal and the edit-mode question name the answer to record (Request
Changes when they handed the plan back, with their words as the change, or
Approve Plan when they finished it), so the agent never goes round; a question
about several Units keeps today's words, since a reply there can be about some
of them. In a checkout that claimed its team Unit after the plan question was
shown, the person's turns go to the Unit's own record: a reply there sent after
the question was shown answers it (`replyTurnsAfter`), and a switch-off they
send there is taken as theirs, as when no plan question waits
(`planApprovalOffStands`).

**AI-DLC's records.** A file-tool or shell write whose every target is a stage's
record output under `aidlc/spaces` passes in every Plan Approval state: a stage's
own outputs, another stage's, the phase-boundary verification report under
`<record>/verification/`, the stage's learnings diary, a Unit's plan files in a
parallel batch. Not the engine's own files there, which only the engine writes
(`aidlc-state.md`, `intents.json`, `.aidlc-engine/`, `audit/`, and a delegated
worktree's `.aidlc-plan-approval/`), nor a path reached through a symlink or
hard-linked to another file (a link Google Drive Folder backup holds in its
`.tmp.driveupload` folder while it uploads the file does not count). Nothing in
a record stands in for the person's
answer: the approval is the engine's receipt, minted from the person's own
recorded turn and kept outside `aidlc/spaces`. Three files outside that folder pass
too, exactly: the composer's grid proposal
(`aidlc/spaces/<space>/intents/.aidlc-engine/composer-proposal.json`, the
`proposalPath` that `detect --json` prints), a person's answer text in the
project's `.aidlc-engine/answer-text/` folder for `log answer --details-file`,
and a person's request directly inside `aidlc/.aidlc-engine/request-text/` for
`next --request-file`; a shell write to one, a write that also names another
file, or a path through a symlink is judged like any other.

**While the engine's recovery question is open.** When a published
guard-recovery ask is the active directive, source writes wait until the engine
routes work again, with a refusal that says the question is open and that `next`
shows it again; AI-DLC's records and the engine's own commands (the one that
carries out the answer the person picked among them, and a jump the person
asks for to a stage the question did not offer) pass as above. See
[Guard admission and recovery asks](12-state-machine.md#guard-admission-and-recovery-asks).

**PowerShell commands.** A shell call the harness ran in PowerShell (both Kiro adapters mark `execute_pwsh` with `aidlc_shell: "powershell"`, and the Kiro CLI adapter marks its shell tool on Windows under every name, `execute_bash` and `shell` too, since Kiro CLI runs it in PowerShell there; the Copilot adapter marks a terminal command whose shell is `pwsh` or `powershell`, one that VS Code's terminal runs on Windows without naming a shell, the Copilot CLI's shell call on Windows, which reaches the hooks as `Bash` with no shell named, and a shell call named `powershell` (the Copilot runtime's own name for its shell tool) or `pwsh`) is read as PowerShell when it is plain: literal words, commands joined by `;` or `|`, a leading `&` call operator, and stream redirects that write no file (`2>$null`, `*>$null`, `2>&1`). What a plain line writes is read as PowerShell binds it, by the same reader as the review freeze: a `\` separates a path on every host, and a cmdlet's named values (`New-Item -ItemType Directory`) are not paths. In that reading the planning commands above also run as `aidlc.cmd`, by the full path of the installed `aidlc.cmd` launcher or the active `aidlc.exe` (compared by file identity; a retained version is not the engine `aidlc` runs), and after `cd` or `Set-Location` to the current directory. `aidlc.cmd` arguments containing `"`, `%`, `&`, `<`, `>`, `^`, `|`, or `!` still need approval, because cmd.exe parses them again. The read-only cmdlets `Get-Content`, `Get-ChildItem`, `Get-Item`, `Test-Path`, `Resolve-Path`, `Select-String`, `Select-Object`, `Measure-Object`, `ConvertFrom-Json`, `Out-Null`, `Out-String`, `Write-Output`, and `Format-List`/`Format-Table`/`Format-Wide`/`Format-Custom`/`Format-Hex` need no approval by name, with a comma list among their words (`Select-Object Name,Length`). `New-Item`, `Set-Content`, `Add-Content`, `Clear-Content`, `Out-File`, `Tee-Object` and `Set-Item` (by name, or an alias such as `ni`; never `sc`, which PowerShell 7 runs as sc.exe) write only the paths they bind, so a write of AI-DLC's own records into a stage's record folder passes as a file-tool write there does; a wildcard in a bound path, a path taken from the pipeline, and a write of the person's code still need approval, and so does `>` into a file, as do variables (`$exe = '...'; & $exe`), subexpressions, script blocks, a cmdlet named by path or with an extension, and every other path-qualified program. A command outside the plain reading keeps the POSIX reading. On Windows, unmarked shells also accept `aidlc.cmd` and the quoted engine paths. An unmarked shell may not be PowerShell, so the cmdlets, `Set-Location`, and `2>$null` still need approval there; on Linux and macOS unmarked shells read as before.

**Recovery commands.** `aidlc-guard-operation.ts` supplies the structured
`restart-stage`, `abort-bolt`, `lower-fence`, `reopen-unit`, `review-advisory`,
and `record-unit-completion` operations and renders their native or source commands. For a command remedy, the conductor waits for the required human selection, then
executes the exact returned command. The `lower-fence` remedy's command is the
setter, `aidlc engine config set guard.<fence> off` in a native install, which
`PreToolUse` also admits by its exact shape.
Plan Approval recognizes two native recovery shapes without a published
selection marker: the setter `aidlc engine config set guard.<fence> off` for
one of the four switchable fences, whose write still refuses lowering except
for a no-op or the fixture/harness-launch presence bypass, and the abort only in
the emitted argument shape: `aidlc engine bolt abort --name <unit> --slug <slug>
--reason 'stale review recovery exhausted' --discard`, with concrete identifiers
and no extra arguments. This narrowly admits an attempt to recover; the Bolt
command follows the same trusted-tool admission as its source-mode equivalent.
Conductor-prose-obtained abort consent remains the trust boundary: it is required
by the protocol, not authenticated by this Plan Approval exception. A direct
review refusal prints its ask without publishing a selection marker; requiring
that absent marker here would prevent the offered abort. The unchanged
`--discard` command now parks the working-tree snapshot or remaining branch tip
and reviewed source refs before removing the live checkout and branch. With
a restorable descriptor, the abort result supplies `restore_operation` with route
`worktree` and exact argv args, including `--parked <stamp>` and
`--repo <name>` or `--repo .`, followed by `--intent <record-dir-name> --space <space>`
to pin the owning intent. On a human restore request, the conductor invokes
`{{INVOKE}} engine worktree <args...>` with each listed arg passed exactly as a
separate argv argument, never joined into a shell command. This recovers files
in a separate restored checkout, not by reviving the live Bolt. The optional
`restore_hint` is human display text only, safely rendered by
`renderEngineInvocation` using the same native/source selection, harness
validation, and shell quoting as guard remedies. A rendering failure omits the
hint and supplies `restore_hint_error`, but keeps the operation and restoration
offer. If only reviewed source refs remained, the `evidence-only` descriptor
has `parked_commit: "-"` in discard; abort retains the ref, stamp, mode, and
repository but omits `restore_operation`, `restore_hint`, `restore_hint_error`,
and `parked_excludes`. Restore refuses that selection; doctor offers purge only.
A mechanical selection receipt remains a candidate for later hardening, not a
check added by this recovery behavior.
The restart continuation, native or through `bun <harness-dir>/tools/aidlc-jump.ts`
(which must be the installed tool itself: a real file, no symlink), has a
recorded ask and separately verifies its human selection. Other Bolt commands gain no exemption, and abort admission
never approves generation or a review verdict.
Directive validation binds each command to its structured operation and target.
For interaction, exact feedback, and failure handling, see
[Guard admission and recovery asks](12-state-machine.md#guard-admission-and-recovery-asks).
For the user-facing set-aside explanation, file recovery, exclusions, and
doctor/purge commands, see [getting the files back](../guide/15-troubleshooting.md#a-bolt-attempt-was-set-aside-getting-the-files-back).

This is one of the framework's flow-altering hooks and `PreToolUse` controls. The stage prose says generation never begins before the human answers "Approve Plan" - a field report showed a conductor generating the code first and backfilling `code-generation-plan.md` beside `code-summary.md`, turning the plan into a retroactive summary. The stage-completion artifact guard cannot catch that inversion (it fires at completion, when the backfilled plan already exists), so this hook, when its fence is on, refuses both delegated and inline generation before it starts. A second field report showed the opposite failure: a valid approval was destroyed between the turn that offered it and the turn that recorded the answer, because the question path republished the directive and the republication deleted the plan-approval runtime state. Approval now binds to content and attempt, so re-asking the engine cannot withdraw it.

**Decision.** The guard requires a current v2 code-generation directive; there is no Current Stage fallback. Where the developer's start hands it the plan (Claude Code with this install's settings.json registering the stage-rules hook on SubagentStart), a start message that names no target is for the step's one target and need not carry the brief's sections; everywhere else, and for a parallel batch, it carries the brief as before. Copilot's and opencode's adapters hand the guard the start message as the stage-rules hook rewrote it. A run-stage selects its exact Unit or the zero-Unit stage target; an `invoke-swarm` marker carries its concrete active Unit list. The fingerprint binds the plan and instructions content, plus the Testing Contract hash, to project+intent, target, and the stage-attempt floor. The plan is taken over a projection that excludes ticked plan task markers and, for plans reviewed before review records existed, a terminal `## Review` appendix, so ticking a step never changes the content binding and a legacy embedded review does not either; other edits follow the postapproval content rule below. The instructions are bound byte for byte (line endings aside): they are handed to the developer in full, so a section appended after approval changes the content binding and follows the same postapproval rule. Because the plan's appendix is excluded from the approval, a developer handoff that quotes it is refused when the fence is on; the body-only brief comes from `aidlc-testing-posture.ts brief`. A review recorded now lives in its record and touches no plan byte. The workspace source the plan was written against is bound separately, by the `[Planned Source]` tag the fingerprint command prints. Markdown `[Answer]: Approve Plan` is context only, and the `PLAN_APPROVAL_RECORDED` row is provenance, with one exception: a checkout that holds no receipt for the target, attempt and fingerprint (the receipt lives in the git-ignored runtime folder, so a teammate's clone or a second laptop never has it) reads the committed row in its place, when the latest plan-approval answer on record for that target is that row, the person's Approve Plan (no override, no batch) for the same run floor and fingerprint. What the approval binds is unchanged (content, target, intent, stage attempt, and the prompt hash, which is taken with CRLF read as LF so a checkout Git gave CRLF line endings reads the same prompt); only where the evidence is read changes, and a changed plan, a new attempt or a later Request Changes still asks. Where this checkout issued no Code Generation step for the work (a clone, or one whose last step here was at another stage), `next` reads the build step it is about to issue on the marker its publication builds on (the step this checkout issued last for the work, or a fresh one); its revision and epochs are provenance, which nothing the approval binds reads, and the plan-approval guard and generation start read only the published marker. On every harness except a legacy Kiro IDE window, the engine asks: `next` emits a `plan-approval` ask once the plan is ready, and the human-turn hook keeps the person's reply from any chat on this piece of work, and the conductor records their choice with `answer --checkpoint plan-approval`, which takes the fingerprint of the files as they are then and writes the questions-file tags and answer, the receipt, and the `PLAN_APPROVAL_RECORDED` row (`Asked By: engine`, with `Person Reply`); the question itself lives in the protected runtime directory beside the receipts. The recorded-decision path described next remains for the legacy Kiro IDE picker: `aidlc-log.ts decision` and `answer` bind the session named by `--session`; when it is omitted they resolve the invoking conversation's session by the workflow-selection rule (the hook-injected `AIDLC_SESSION_OVERRIDE`, then the process ancestry), and refuse naming the `--session` argument to add when none resolves. An explicit `--session` must already be a canonical session id (the only ids the human-turn hook records answers under); any other value is refused before anything is minted or accepted (no challenge, no `CHANGE_ACCEPTED` row, no `[Planned Source]` re-baseline; the only row it can write is the best-effort `ERROR_LOGGED` row that refused commands write), and the `sessionless:` placeholder owner of a directive issued outside a live chat is named as such. The human's reply must be recorded under that same session. `decision` refuses before minting anything when the workspace source cannot be bound (exit code 1, stderr carries `{"code":"PLAN_APPROVAL_SOURCE_UNBINDABLE","remedies":[...]}` with the repair remedy first and the human-only break-glass last, and the human sentence); a planned source recorded as `unbindable` while the workspace binds now is judged as drift from that recording (strict: re-run the fingerprint command, which now records a real source; relaxed: the tag is re-baselined before the challenge). `decision` also refuses before minting when the hook heartbeats under `<record>/.aidlc-engine/hooks-health/` show the workflow advanced more than five minutes after the hooks last fired (the doctor's own staleness test and slack): the message begins `hooks are not firing in this session` and carries the doctor's recovery text, because the human's answer to the challenge is recorded by the hooks; a project with no heartbeat files is not refused. On success `decision` prints `{"emitted":"DECISION_RECORDED","stage":...,"challengeId":...,"challengeFile":...}`: the id and project-relative file of the challenge the later `answer` must pair with, so a decision re-run for a changed plan is visible as a replaced challenge instead of a mystery refusal at the receipt. When `--session` names no session active in this project (neither the one it last saw nor one with a binding), the output adds a `warning` naming the `AIDLC Runtime Session:` line; it is advice, not a refusal, so the conductor can correct the session before the human is asked. The refusal when no session resolves and the receipt refusal for a session with no recorded prompt, or with no answer to the current prompt, carry the same pointer and a recovery step that holds on every harness: record the decision again with the Runtime Session value, or, when the conversation shows no `AIDLC Runtime Session:` line, start a new chat session and run the entry command. Prompt-submit and native Claude `AskUserQuestion` / Codex `request_user_input` PostToolUse responses create protected evidence that the person replied, with their exact words; nothing reads a choice into them, and the conductor's `answer` names the choice they made. A picker reply pairs only when the picker is a single-choice question whose text hashes to the `--decision` text the challenge recorded and whose options are exactly `Approve Plan` then `Request Changes`, in that order, so a typed `1` always names Approve Plan (the only labels `decision` accepts outside the legacy nonce offer); any other picker, a multi-select picker, or a reply with several picks records nothing. A reply that is exactly one offered option (its number or its label; its letter only on the questions file's own answer line, where the options are shown lettered) is also recorded as the person's pick, and an `answer` naming the other choice is refused; grouped approval and the legacy Kiro IDE nonce labels record only such an exact pick. Any other reply is the conductor's to read: it records the choice the person made, carries out an instruction that came with an approval, answers a question and lets their next reply decide, and records an approval that also asks to stop for now with `--park`. `aidlc-testing-posture.ts reply --session <id>` prints, read-only, whether the person has replied to the pending question yet; `--session` resolves like `decision` when omitted. Re-running `decision` for the same plan keeps a recorded answer. Re-running `next`, a Stop-hook probe, a route check, or a reissued directive for the same target and attempt preserves an approved receipt, whether the planning was inline or swarm-republished; a different intent or target, a new stage attempt, or a human Request Changes still requires its own actual approval. Plan, instruction, and contract edits, including updates after Testing Posture, scope, strategy, or project type changes, follow the effective-fence rule below; source changes follow the source-drift policy. On the receipt-validated path, the first authorized generation mutation changes the receipt from approved to generation, which consumes the approval for that attempt on that checkout (a clone starts its own build of the approved plan from the row).

**Per harness.** Claude, Codex, Cursor, opencode, and Copilot route native dispatch/mutation payloads to the shared hook (on Copilot, both VS Code's `runSubagent` and the CLI's `task` launches). Kiro CLI agent-v1 registers it on the conductor and every writable worker; v3/KAS ships standalone prompt-submit and PreToolUse registrations. The `kiro-ide` row (Kiro IDE 1.x and Kiro CLI v3) ships its PreToolUse registrations as `.kiro/hooks/*.json`. Populated arguments use the shared target-aware guard. Both Kiro adapters recognise the shell under every name the runtime uses (`execute_bash`, `execute_pwsh` on Windows, `shell`), normalise it to `Bash` before forwarding and mark `execute_pwsh` as PowerShell, Kiro CLI's adapter every shell name on Windows (see PowerShell commands above); the Kiro IDE adapter also routes all three names through the same legacy recovery branches, and denies an unattributable mutation-capable payload only while a Code Generation workflow is active, so a no-workflow shell call (the `next` that starts the loop) is never refused by this guard. Legacy argument-less calls permit only measured `fs_write`/`str_replace` planning; unsupported writes create a protected violation. That is this guard's rule alone: the row's review-freeze and state-transition registrations refuse any call whose input cannot be read, an argument-less write included, so on the `kiro-ide` row such a write does not run. The next opaque shell attempt runs only the adapter-owned engine recovery chain, blocks the unknown original command, and restores canonical planning. Unknown tools are mutation-capable unless explicitly safe reads. Source discovery hard-excludes dependency/cache/virtualenv trees, preserves tracked files under conditional build/output names, and hashes source-like external directory targets under bounded file/byte limits.

**Guard Policy: the drift half.** Approving a plan is about the plan and its test instructions, so a workspace source that moved after approval never asks again, on any Guard Policy: generation start, the brief, `begin`, and this hook each accept the move once, with one `CHANGE_ACCEPTED` row, one `change_notices` line naming the files (`N files changed since this plan was approved: <paths>. Building <target> now.`), and the recorded source re-baselined so the same move is never reported twice. AI-DLC's own files (`aidlcOwnedSourceKey`: an AI-DLC update the person took) are left out of that line, and a move of only those files records and says nothing. On those paths only a source that cannot be read at all still refuses under `strict`, because nothing could then say what the build starts from. Swarm prepare is the exception under `strict`: when the parent source moved after approval and the person's own files moved since the build's last verified source, it refuses (`Parent source has changed since Plan Approval`) until the plan is approved again, and `aidlc-worktree merge` then refuses the same change (against the stage-entry baseline, or the previous landing) until it is undone or Guard Policy is `relaxed`. On a machine without AI-DLC's own copy of the last landing's listing (a clone, a teammate's), prepare reads what that landing left from the row's `Merge commit` (`swarmSourceUnchangedInStage`), each repository's from its own last landing, and compares it the same way; where no commit can tell (the first batch with no stage-entry baseline here, the listing a send-back kept, a repository with no landing yet, the workspace root of several repositories, a landing commit the clone lacks or cannot read) it goes on, as a build in one checkout does. While the Units are built side by side, files Git ignores and does not track are no move either: when it can tell that only they and AI-DLC's own files moved since the approval (from the approval's listing, or from the build's own compare when the plan was approved after the landing the files are still as), generation start records and says nothing. "Review the plan" from the person asks again: the conductor records the request (`answer --checkpoint plan-approval --details "Review the plan"`) and the next `next` shows the question before anything else is built.

**Postapproval content changes.** For the same intent, target, and stage attempt, edits to the plan, unit test instructions, or Testing Contract reopen approval when the effective `plan-approval` fence is on (Guard Policy `strict`; status names it `plan re-approval`). A fence lowered by `relaxed` or `off` permits continuation with the current content through the engine without mandatory reapproval. Testing Posture, scope, test strategy, and project type input changes use that same rule: refresh the current contract and instructions as needed and continue while the fence remains lowered. The conductor does not reset the answer, re-fingerprint the approval, or invent a replacement receipt for that continuation. The original human answer and approval evidence still describe only what was actually approved. One exception at completion, under every fence: a Testing Contract that moved after the build was reviewed (a testing practice kept at the learnings step) does not reopen approval for that build, because its terminal review was recorded under the plan's own contract (`Testing Contract` on `REVIEW_COMPLETED`; a Unit built in a swarm worker's checkout records none, and a delegated approval never reads one, so its completion is held for a moved contract); it applies from the next plan, `next` hands over the build's finish (unless the person asked to see the plan again, which goes back to the plan and holds the completion until it is answered), and a write the build would make is still refused with a refusal that names that `next`. A contract that moved before the review still reopens it ([State Machine](12-state-machine.md#stage-machine)). New attempts, explicit Request Changes, and other gates keep their existing rules.

**Guard Policy: the fence half.** Once the predicate above has decided to block, the hook calls `codeGenerationPlanApprovalFence` before it refuses. That helper uses `decideFence` with the live verified parent intent for delegated workers, or the current project otherwise. A `stand-aside` (the fence lowered by `relaxed`, `off`, a `Guards Off: plan-approval` entry written before `guard.plan-approval` became an alias of `plan-approval`, or `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1`) prints one line naming the dispatch or write target, writes one `GUARD_STOOD_ASIDE` row once the build has started, where the call starts it (below), and exits 0. The row is the fence's account of what it let through, not approval evidence, so a ledger that cannot take it (busy or not writable) never refuses the build: the line then says it was not recorded, and the miss goes to the hook health log the doctor reports. A generic human reply cannot lower this fence: a `hold` refuses exactly as described above and names no switch, because the only switch left is turning plan approval off, which is the person's idea alone; the engine asks about an edited plan again on the next `next`. Initial Plan Approval (while plan approval is on) is the engine's question either way; postapproval content changes follow the effective-fence rule above. A lowered fence never supplies a missing or stale directive, a target, or an approval, so those refusals stand under every Guard Policy (plain text ending "The plan-approval setting is unchanged.") in the same words the fence-on refusal uses, with two exceptions, each the last instruction on record (`setAsideBuildUnderOff` in aidlc-testing-posture.ts): under Guard Policy `off`, a build step a compaction, a task-list sync or a Copilot sync set aside (the marker reads `kind: "error"` with `out_of_date.kind: "run-stage"` and still matches the state); and under `relaxed` or `off`, at the held Code Generation gate, the build step whose own report opened the gate, which moved the state past it and published no step after it. When the person's approval for its target still stands, the write, the shell command, `testing-posture brief` and the developer handoff go on as they did while it was current, with one `GUARD_STOOD_ASIDE` row and nothing said (the row names why the step went out of date where a writer recorded it, and says only that it went out of date at the held gate); at the held gate AI-DLC's own commands this guard holds (a jump or a switch nobody asked for) still wait for a current step. A question, any other gate, a parallel batch, a step whose rules were still arriving, a missing step and a step a jump replaced keep the refusal and its `next`. Every refusal names the step that ends it in this install's spelling (`aidlc engine orchestrate next`, or `bun <harness-dir>/tools/aidlc-orchestrate.ts next` in a source tree; for an isolated Code Generation run's step, that run's own `next --stage code-generation --single --scope <its scope>`), to be run exactly as written, as a command of its own, because a wrapper around it, a relative path after a `cd` the guard cannot follow, or a variable on its line makes it one the guard holds. When the directive went stale (the chat compacted, the state moved) or is still the Plan Approval question, and the check `next` uses says the plan it was building is approved, the refusal says so (or, with the fence lowered, that the person approved an earlier version and the build may go on with the changes), so the agent does not ask the person again. A developer handoff refused for the handoff itself (no target or several, a target this workflow does not build, a contract line that is not the approved plan's) says that, not that the plan is unapproved, and names the exact `testing-posture brief` command for the target the current step builds.

**What starts no build.** A call this guard judges and lets through starts its target's build: the approval's receipt moves and the plan's task markers open. One kind does not. While a review of the target waits for its verdict, a shell command whose writes cannot be seen (a variable, a substitution, a script) and that names no code (no file, or only files outside the project and a stage's own records, such as the review file) goes through and is recorded the same way, and starts nothing, on any Guard Policy: a person may have a changed plan reviewed before it is built, and what the reviewer runs there is no build. The developer dispatch, a write that names code, and a tool the guard does not know start the build while a review waits too, and every such command does once the verdict is in. A batch of Units that is out starts as it always does.

**Before a plan is picked.** While a chat's plan question for new work is
open (the question store's plan question for new work that chat asked: a root
question, or the first one a routing question's new-work answer leads to; until
the work it starts retires it), the guard keeps each project file the agent's call writes,
read exactly as it reads targets for the plan (`mutationIntent`), with what the
file held just before the first write: its source-listing content id, its git
blob and HEAD (`core/tools/aidlc-before-pick.ts`). It does so before any of its
plan checks, in a chat that joined no work too, and it refuses nothing; a write
it cannot read goes unkept. AI-DLC's own files are never kept. The pick says the
ones that still differ once, with the way back
([Lines carried to the next spoken step](03-orchestrator.md#lines-carried-to-the-next-spoken-step)).
Once the work has started, the same call keeps the agent's writes with that
work while a chat taking part in it writes before Code Generation: the stage
the work is on (its Unit Stage under unit-major Construction, else its Current
Stage) declares no `workspace_requires` and comes before code-generation, and
the step the engine last issued is not a Code Generation step. While the
person's own park stands (`parkedByThePerson`), nothing is kept: what the agent
writes for them then is theirs. Each approval of the work names the kept files
that still differ, once, and spends the record; an approval of a stage that
declares `workspace_requires` spends it unsaid.

---

### PreToolUse: aidlc-review-freeze.ts

**Source:** `.claude/hooks/aidlc-review-freeze.ts`
**Trigger:** Before file-write and shell tool calls (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `Bash`; registered in the shared PreToolUse matcher group, self-filtering to mutation-capable calls)
**Purpose:** Enforce the reviewer-module terminal-receipt ordering deterministically - the write-freeze between a terminal review receipt and the gate

This is one of the framework's six flow-altering hooks and one of its five `PreToolUse` controls. Each `REVIEW_COMPLETED` row records a SHA-256 fingerprint of the review artifact manifest: produced output paths and bytes plus question content with only the canonical confirmation answer masked, as described below. The gate/completion precondition checks that fingerprint independently of which harness or tool changed the file, subject to the existing Change Control policy below; the audit-event floor remains an early invalidation signal. Autonomous swarm finalization also requires every applicable required artifact to exist as a file in the worktree hosting that Bolt (an absent optional output remains a valid fingerprint entry). Field traces showed prose losing the ordering contest: a conductor applied reviewer suggestions AFTER recording the terminal receipt, voided its own receipt, re-reviewed, re-edited, and oscillated until the live session wedged at the gate. This hook refuses recognizable writes before they happen, while the content fingerprint is the harness-independent correctness floor.

**Decision.** For each write target the hook checks, against every reviewer-bearing stage that is not yet completed or skipped in the state file: does the path match a reviewed `produces[]`/`optional_produces[]` artifact (`reviewedArtifactUnit`, the engine's suffix matcher with summary inputs excluded), and does a fresh terminal receipt currently cover it (`freshReviewReceipts` - the SAME scan the engine's gate/completion precondition reads, shared in `aidlc-lib.ts` so the freeze window and the refusal window cannot diverge)? Freshness checks both the audit chronology and the current artifact fingerprint under the Change Control policy below. Per-unit stages freeze only the reviewed unit's outputs; an ambiguous per-unit path freezes if any unit holds a terminal receipt. A below-cap adversarial NOT-READY remains nonterminal so the repair loop can edit; terminal NOT-READY under the effective class freezes like READY because no later review pass follows it. A recorded gate rejection, jump, workflow restart, or the person's Fix findings pick at a blocking gate sensor invalidates the receipt; reviewed-output writes and content mismatches follow Change Control. Blocks emit a `REVIEW_FREEZE_BLOCKED` audit row (Tool, Target, Stage, optional Unit) and signal via **exit 2 + a redirecting stderr reason**, ending with the typed guard-recovery ask for the current lifecycle state.

**Summary questions remain editable.** For a stage with `summary_confirmation`,
declared `*-questions` artifacts carry `summaryInput: true`. Their file manifest
entry is `summary-input:sha256:<digest>`: `summaryInputReviewFingerprint`
normalizes line endings and masks only a single visible summary-confirmation
answer value (blank, `Looks correct`, or `Request changes`). Masking uses the
`Bun.markdown`-backed `visibleMarkdownLines` projection, shared with
summary confirmation and Plan Approval tag selection. Raw HTML block content is
never an answer or tag. Trailing HTML comments and examples inside code fences
or raw HTML remain bound. All other question content stays bound; absent or
ambiguous confirmation sections/answers use the full normalized content.
Missing and non-file entries remain distinct.
Required-file checks and safe capture remain in force, and snapshots retain
the actual question bytes for swarm merging.

These questions are excluded from the write freeze, so confirmation bookkeeping
can proceed. Substantive edits still invalidate the review's content binding.
Produced outputs remain frozen; an explicit `review_artifact` naming questions
also remains fully byte-bound and frozen, including its answer line. Identical
reconfirmation can preserve output authorization. Changed confirmed content
follows normal recovery to reconfirm, regenerate or re-save under the current
authorization, and review again. The logger rechecks summary/output admission
before recording a terminal verdict, so masking the answer line grants no
confirmation or approval. Once an `if-present` flow records a summary-confirmation
decision or confirmation in the current attempt, deleting its questions file
does not remove the obligation. Identities for documents unaffected by the
parser upgrade are unchanged. Older question fingerprint projections remain
usable when recomputation matches; only a mismatch requires the existing
re-save / re-review recovery, with parser-semantics changes as a possible cause.
No receipt format change or evidence rewrite is involved.

**Shell writes.** The write-audit-log hook that feeds the engine's invalidation scan is a Write/Edit PostToolUse hook, so a file mutation delivered as a shell command would otherwise be invisible and leave a stale terminal receipt covering changed bytes. The freeze therefore extracts output-redirection targets and operands of common mutation commands before Bash executes. Read-only shell calls produce no targets and pass. The parser lives in `hooks/review-freeze-command.ts`; the Cursor adapter reuses its command and target result within one PreToolUse invocation, and runs the full freeze hook only when a target exists or classification could not complete.

**Identity: none.** Unlike reviewer-scope there is no agent gate - the freeze protects reviewed outputs regardless of who writes them (conductor applying suggestions, a re-dispatched lead, a stray subagent).

**Guard Policy: the drift half.** The invalidation the shared scan performs when a reviewed output, bound question content, or reviewed source a Unit claims changes after a terminal receipt is a governed Guard Policy read. Under `strict` it works as described above: the receipt is stale and the one bounded recovery review is owed. Under `relaxed` and `off` the receipt stays valid for the gate with the reviewer's verdict exactly as recorded, `aidlc-state.ts` writes one `CHANGE_ACCEPTED` row when the gate opens or the stage completes (the engine's `report` carries the human line on its directive as `change_notices`), and the review brief at the gate marks each open finding whose Location names a changed path `Changed after review` (also one on a document in AI-DLC's own record, whose changes the list names only when the engine recorded the write, or whose Location names no file AI-DLC can find; every open finding when the change names no paths or more paths than it lists), as the approval records it (a Unit's own brief, with `--unit`, marks only that Unit's), until a later finished review covers them; it does not say the change again. A review recorded before an ordered build of its Unit had started (`Before Build` on its request) is kept the same way but saw nothing of that build: once the build has started and something changed, `next` names one review of the work as it is now, as the recovery pass, before the completion. At a stage's own gate, the agent's own fixes before it are that later review: they are re-checked once, as the one recovery pass, and their request writes no `CHANGE_ACCEPTED` row. A recovery review asked for anyway and left without a verdict is not owed under `relaxed` or `off` either: `unit complete` and the gate read the one rule (`recoveryReviewOwed` in aidlc-state.ts) and go on. Construction checkpoints read the same value: under `relaxed` and `off` a change to a Unit's code or documents is accepted there too, with one line, and the Unit's approval stands. Under `strict`, a Unit whose reviewed code or documents changed after their review gets the one recovery review, and its checkpoint directs it (`construction_checkpoint.rereview`); each approval of that Unit by the person, and each new attempt they start for it (their Request Changes at its checkpoint or its team gate, or a reopen of its step), opens a fresh one, with checkpoints off too for a team's Units and Units built one at a time.

**Guard Policy: the fence half.** The freeze is one of the five fences, so it is no longer unconditional. Once `verdict.block` is set, the hook calls `decideFence(projectDir, "review-freeze", { hookInput, stateContent })`. `review-freeze` is among the fences `relaxed` lowers, so on a `relaxed` or `off` intent, or after `config set guard.review-freeze off`, the hook prints one line, writes one `GUARD_STOOD_ASIDE` row naming the target, and exits 0 instead of refusing. Under `strict` it keeps refusing, whatever the human said earlier in the turn. What never changes is the receipt: its verdict, its fingerprint, and the audit rows behind it are untouched, so a stand-aside makes the change visible rather than pretending the review still covers the new bytes.

**Fail-open everywhere.** No audit ledger (the common non-AIDLC case, decided before any state read), unreadable state or stage graph, an unknown tool, malformed stdin, or any internal error allows the call. The deterministic off-switch `AIDLC_DISABLE_REVIEW_FREEZE_HOOK=1` disables the freeze entirely. Both describe the shared hook; the Kiro IDE adapter's refusal of a call it cannot read comes before it (Per harness below).

**Per harness.** Claude Code: `settings.json`, third entry in the shared PreToolUse matcher group. Codex: adapter target `review-freeze`, forwarding Bash and fanning `apply_patch` out per touched file (Delete File / Move to included). Kiro CLI: keeps one literal `fs_write` matcher for the live-proven `write`/`fs_write` alias family and `execute_bash` on the conductor and every writable delegate; `str_replace` and append arrive as `fs_write` command modes, so the same registration covers them once; a shell command reaches the hook marked `aidlc_shell: "powershell"` when it is `execute_pwsh` or runs on Windows, read as PowerShell as on Kiro IDE (below). Write/edit events feed `audit-and-sensors` afterward so normal invalidation remains complete. opencode: the plugin's `tool.execute.before` for `bash`/`write`/`edit`/`apply_patch`. Kiro IDE: the `review-freeze` member of the one `aidlc-guard-tool-call.json` PreToolUse registration, whose own matcher names exactly the write and shell tools the adapter forwards (so reads and other tools reach no freeze check); the adapter forwards each write tool (`write`, `fs_write`, `create_file`, `fs_append`, `str_replace`, `delete_file`, `apply_patch`, `edit_file`) as Write/Edit with its target path, and each shell tool as Bash, with the payload's session. No payload of `create_file`, `apply_patch` or `edit_file` is captured, so each is checked by the path fields the adapter reads, and a patch whose paths are only in its text is refused as a call the adapter cannot read (below). Kiro runs the hook on a delegated agent's own calls as well, under the conductor's session (measured on Kiro IDE 1.2.4). Every PreToolUse payload of the supported builds (Kiro IDE 1.1.70 and Kiro CLI 2.24.1 or later) names its tool and fills its input, so the adapter refuses a call whose input it cannot read (no payload, a malformed payload, no tool name, a write that names no file, a shell call with no command) for this hook and the state-transition guard alike, before either runs: inside or outside a workflow, under every Guard Policy, and with `AIDLC_DISABLE_REVIEW_FREEZE_HOOK=1`, which switches off only the shared freeze. The refusal names those builds and says to update an older Kiro. A readable command that writes nothing still reaches the hook. An `execute_pwsh` command reaches this hook and the state-transition guard marked `aidlc_shell: "powershell"`, so the shared target reader reads it as PowerShell: a `\` is a separator (in `~\`, `$HOME\` and `${HOME}\` too, in any case; on Windows `~`, `$HOME` and a bare `Set-Location` name the user profile, `USERPROFILE`, with `HOMEDRIVE`+`HOMEPATH` as one more candidate, not `HOME`; no other variable, `$env:` ones included, is read from the hook's environment), `Tee-Object` and the content cmdlets bind their path parameters, and `Set-Location`/`Push-Location` (and `cd`, `sl`, `pushd`) move the reading like a `cd`. The state-transition guard adds that reading to its POSIX one. A PowerShell command the reader cannot read gets no policy of its own here.

---

## Project-Wide Hooks

These three hooks fire regardless of whether the `/aidlc` skill is active.

### SessionStart: session-start.ts

**Source:** `.claude/hooks/aidlc-session-start.ts`
**Registration:** `settings.json` under `hooks.SessionStart`
**Purpose:** Inject workflow context as `additionalContext` JSON on session resume

When Claude Code starts a session (or resumes after compaction), this hook checks for an active workflow and injects key state fields into the conversation.
On every fire, before any workflow guard, it records the current session and pid
ancestry and, if `AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1` is set in its launch
environment or recorded with `aidlc config flags --bypass`, writes
`presence-bypass-<session>` in the Plan Approval runtime directory.

**Processing steps:**

1. **Project directory resolution:** Multi-fallback methods (`$CLAUDE_PROJECT_DIR`, script path outside a compiled runtime payload, CWD).
2. **State file guard:** Exits if no `aidlc-state.md` exists.
3. **Health heartbeat:** Writes to `.aidlc-engine/hooks-health/session-start.last`.
4. **Session event:** Appends `SESSION_STARTED` (startup/clear) or `SESSION_RESUMED` (resume); compact emits nothing (PreCompact owns it).
5. **Commit-provenance sweep (opt-in, off by default):** Only when `AIDLC_SESSION_ANCHOR=1` — best-effort `runAnchor` reconcile over the last 25 first-parent commits, so manual commits that landed reviewed claims gain `SOURCE_COMMITTED` anchors (idempotent; skipped on compact and rebind probes; never blocks startup). Unset, the hook writes no anchors and does no provenance work. Anchors are enrichment that `aidlc attest resolve` never reads. See [Commit Provenance](20-commit-provenance.md).
6. **State extraction:** Reads state file and extracts 7 fields: Phase, Stage, Status, Last Completed, Next Action, Agent, Scope. When a Unit is active it adds an `Active Unit:` line with the Unit's state, pause reason, and next action, naming the Unit's own stage (the `Unit Stage` field `unit start`, `pause`, and `resume` record) when that is not Current Stage. Under solo unit-major Construction, where Current Stage stays on the first per-unit stage while each Unit works through the later ones, it also adds `Current Step: <stage> for unit <unit>`, so a new chat names the step the work is really on.
7. **Switched-off checks:** While a recorded switch keeps one of the person's checks off, the context adds a `CHECKS SWITCHED OFF` block, one line per check, for the conductor to say in its first reply. After the lines, for each check a chat can turn back on (only the person's own `aidlc.settings.local.json` records it), the block hands the conductor the command a yes runs, `config flags --clear-bypass <switch> --yes`, which is not one of the lines it says, and to say what that command prints in place of the line. The same block follows the session line when no workflow is active. The lines come from `aidlc-recorded-switches.ts` (see the kill switches in the CLI reference).
7a. **Active space method copy:** Writes the active space's `memory/` files into `aidlc/.aidlc-engine/active-memory/`, the git-ignored copy every harness include reads (`aidlc-includes.ts`), when they differ. The copy of `org.md` starts with the stage protocol's `## Rules every agent follows` section, so a chat that reads the copy holds AI-DLC's own rules outside a stage too. On Claude Code and Copilot the host read its `@`-imports before this hook ran, so when the copy was written just now (a fresh clone's first chat, or the chat after an edit of a memory file) the context says so: with the text of the files written when it fits (Claude Code keeps about 10 KB of a hook's context; measured, 9 KB arrives whole and 15 KB is cut), else by name, there for a question about the team's practices; when they do not all fit, the text of `team.md` and `project.md` written just now still goes in (`project.md` alone when the two do not fit), so a saved conversation language or scope override reaches the chat before its first stage step. The chat is not sent to read them before AI-DLC work: every stage step of that chat carries its rules in full until it next loads its instructions. Nothing is added when the copy was current.
8. **JSON output:** Prints one context line from `hookContextLine` in `aidlc-lib.ts`, the single owner for SessionStart and UserPromptSubmit context and for the human-turn hook's PostToolUse line on a question-box answer (the human-turn hook gathers its notes for a turn into that one line, since Claude Code drops both when a hook prints two). The line carries the text twice: under `hookSpecificOutput` (`hookEventName` plus `additionalContext`), the only place Claude Code reads it (a top-level `additionalContext` reaches nothing there), and as a top-level `additionalContext`, the key adapters read and rewrap for their host, including an older adapter still installed in a project. For SessionStart, the Kiro, Kiro IDE, Codex, Cursor and Copilot adapters deliver it; opencode has no session-start injection (its plugin only marks the session handled). The Kiro IDE adapter, running session-start for a chat's first message, asks for its context in two parts (`wants_context_rest` on the payload) and gets the guidance after where the work stands and the lines said once in the line's own `contextRest` key, beside the whole `additionalContext`, so its message card can put a typed command's answer between them; no other caller asks, and every other host gets the line as before. For UserPromptSubmit, Claude Code reads it, the Codex adapter rewraps it for Codex, and the Kiro CLI and Kiro IDE adapters unwrap it, the Kiro CLI adapter also reading the `firstStepNote` key it asks for; the Cursor and Copilot adapters discard the human-turn hook's output, and the opencode adapter reads only the `firstStepNote` key it asks for (the record-human-turn row above).

The question after an update that a chat's start (on opencode, AI-DLC's next step) puts to the chat is noted for that chat in `<record>/.aidlc-engine/update-commit-asked-<chat>.json`; that chat's first message after the agent asked it that is more than a command (put at the chat's start, the agent asks it in its answer to the chat's first message) names it on its `HUMAN_TURN` row, `Open Question: update-commit`, and removes the note; while the code plan question is the open step, its own record takes that message as before and the row names nothing, the note removed all the same.

**Output format:**

```
AIDLC WORKFLOW ACTIVE
Scope: feature
Lifecycle Phase: Inception
Current Stage: 2.4 User Stories
Status: in_progress
Active Agent: aidlc-product-agent
Last Completed: 2.3 Requirements Analysis
Next Action: resume current stage
```

### SessionEnd: session-end.ts

**Source:** `.claude/hooks/aidlc-session-end.ts`
**Registration:** `settings.json` under `hooks.SessionEnd`
**Purpose:** Emit a `SESSION_ENDED` audit event on every graceful Claude Code exit when an active AI-DLC workflow is present.

**Lifecycle:**
1. **Session ownership:** A binding decides first: a binding to a record ends there, and a binding to no intent pins the session so only a flat root workflow can take the end. Without a binding, resolve the session's UUID stamp to its intent and space. If a UUID-backed workflow exists but this session has neither, exit without emitting; falling back to the shared active cursor could attribute another concurrent conversation's intent. A session that has not joined the resolved workflow emits nothing.
2. **Workflow guard:** Exits silently when the resolved intent has no `aidlc-state.md` (the canonical "active workflow" marker). A workspace shell with no created intent emits nothing.
3. **Audit emission:** Appends `SESSION_ENDED` and its health heartbeat to the resolved intent via `aidlc-audit.ts`. Pairs with `session-start.ts`'s `SESSION_STARTED` for session lifecycle observability.

### Status Line: aidlc-statusline.ts

**Source:** `.claude/hooks/aidlc-statusline.ts`
**Registration:** `statusLine` in each person's own `.claude/settings.local.json`, written when they choose AI-DLC's status line at setup or with `/aidlc --statusline on` (its value ships in `tools/data/harness.json`); invoked through the engine
**Purpose:** Real-time workflow progress in the terminal status bar

**Output format:** `[AIDLC] PHASE [▓▓▓▓▓░░░░░] n/m > Display Name -- Agent`

Special states: `[AIDLC] ready` (no workflow), `[AIDLC] COMPLETE [▓▓▓▓▓▓▓▓▓▓]` (finished).

**Processing steps:**

1. **Project directory resolution:** 4 fallback methods (stdin JSON `workspace.project_dir`, `$CLAUDE_PROJECT_DIR`, script path via `fileURLToPath` unless it lies in a compiled runtime payload, CWD).
2. **Ready fallback:** Outputs `[AIDLC] ready` if no state file exists or phase is empty.
3. **State extraction:** Reads Phase, Stage, Agent from state file via single-file regex. Maps stage slugs to display names. Strips `-agent` suffix. The stage shown is the step the person is on: working one Unit at a time, Current Stage stays on the block's first stage, so the line names the `Unit Stage` field with the `Active Unit` beside it, or else the stage and Unit of the engine's last step (`.aidlc-engine/active-directive.json`) when the state has not been written since, as `> Code Generation for u2-note-tags`. The Active Agent shows only beside Current Stage.
4. **Phase-scoped progress:** Counts `[x]` checkboxes under the current phase heading (`### <Lifecycle Phase> PHASE`), excluding SKIP and `[S]` (jump-skipped) stages. Produces `{done, total}` which feeds both the 10-char unicode bar (`▓`/`░` via `floor(done·10/total)`) and the `done/total` ratio (e.g. `4/7`). Bar and ratio share one scope so they advance together.
   In a Unit walk (unit-major Construction) the stage checkboxes tick only once every Unit has finished a stage, so while a Unit is still open and the step shown is for a Unit, the bar and ratio give way to `Unit N of M`: that Unit's place in the walk's order, of the Units in the Unit DAG's edge block (`inception/units-generation/unit-of-work-dependency.md`, read with the engine's own parser, `parseBoltDag` in `aidlc-unit-dag.ts`), for example `[AIDLC] CONSTRUCTION Unit 2 of 2 > Code Generation for u2-note-tags`. With no Unit step on record (between steps in a teammate's clone) the stage count stands; `/aidlc --status` reads the walk itself and says where each Unit stands.
5. **Model + context + usage:** Extracts model ID, context percentage, and transcript path from stdin JSON. Abbreviates the Bedrock prefix to `BR:` and colors context green/yellow/red. The optional `↑<in> ↓<out> $<usd>` segment reads the ledger's active-workflow/current-session aggregate; it never displays the cumulative workspace diagnostic total.
6. **Complete detection:** If Status is `Completed`, outputs `[AIDLC] COMPLETE [bar]`.
7. **Graceful degradation:** Each segment is appended only if it has a value.

---

## Audit Event Taxonomy

The audit trail (the intent's `audit/` shards) uses the event taxonomy defined in `.claude/knowledge/aidlc-shared/audit-format.md`. Every event is tool-owned or hook-owned - the conductor no longer emits events from prose. See [State Machine](12-state-machine.md) for the canonical emitter registry and the audit-first atomicity rules; the summary below is a cross-reference, not the source of truth.

### Event Categories

| Category | Count | Events | Logged By |
|----------|-------|--------|-----------|
| **Session Lifecycle** | 6 | `SESSION_STARTED`, `SESSION_RESUMED`, `SESSION_COMPACTED`, `SESSION_ENDED`, `HUMAN_TURN`, `HOST_TURN` | Hooks (session-start, validate-state PreCompact, session-end, human-presence mint; `HOST_TURN` is the mint's advisory row for a prompt the host made) |
| **Workflow Lifecycle** | 10 | `WORKFLOW_STARTED`, `WORKFLOW_COMPLETED`, `WORKFLOW_PARKED`, `WORKFLOW_UNPARKED`, `WORKFLOW_ARCHIVED`, `WORKFLOW_UNARCHIVED`, `STATE_UPGRADED`, `INTENT_REPOS_CHANGED`, `INTENT_CHECKOUTS_CHANGED`, `INTENT_DELETED` | `aidlc-utility.ts intent-create` and `intent archive`/`unarchive`; `aidlc-orchestrate.ts report`/`park` through internal state emitters |
| **Phase** | 4 | `PHASE_STARTED`, `PHASE_COMPLETED`, `PHASE_VERIFIED`, `PHASE_SKIPPED` | `aidlc-utility.ts intent-create`; lifecycle outcomes reported through `aidlc-orchestrate.ts` |
| **Stage** | 9 | `STAGE_STARTED`, `STAGE_AWAITING_APPROVAL`, `STAGE_REVISING`, `STAGE_COMPLETED`, `STAGE_SKIPPED`, `STAGE_JUMPED`, `STAGE_DEFINITION_CHANGED`, `SHARED_INPUT_AMENDED`, `STAGE_OUTPUT_AMENDED`, `SOURCE_WORK_NOT_FOUND` | `aidlc-orchestrate.ts report` (internal state emitters), `aidlc-jump.ts`, `aidlc-orchestrate.ts` (`STAGE_DEFINITION_CHANGED`, `STAGE_OUTPUT_AMENDED`), `aidlc-state.ts` (`SOURCE_WORK_NOT_FOUND`, from Code Generation's source-work check) |
| **Initialization** | 3 | `WORKSPACE_SCAFFOLDED`, `WORKSPACE_SCANNED`, `WORKSPACE_INITIALISED` | `aidlc-utility.ts intent-create` |
| **Interaction** | 15 | `DECISION_RECORDED`, `GATE_APPROVED`, `GATE_REJECTED`, `QUESTION_ANSWERED`, `QUESTION_REPLIED`, `QUESTION_UNANSWERED`, `QUESTION_ASKED`, `QUESTION_SHOWN`, `REQUEST_ROUTED`, `SUMMARY_CONFIRMATION_RECORDED`, `PLAN_APPROVAL_RECORDED`, `PLAN_APPROVAL_SKIPPED`, `REVIEW_REQUESTED`, `REVIEW_COMPLETED`, `PIPELINE_LINK_COMPLETED` | `aidlc-log.ts`, `aidlc-state.ts`, `aidlc-plan-approval-ask.ts`, `aidlc-orchestrate.ts` (`REQUEST_ROUTED`, `QUESTION_ASKED`, `QUESTION_SHOWN`), `aidlc-record-human-turn.ts` (hook) |
| **Navigation** | 9 | `SCOPE_CHANGED`, `SCOPE_DETECTED`, `DEPTH_CHANGED`, `TEST_STRATEGY_CHANGED`, `REVIEW_CLASS_CHANGED`, `RECOMPOSED`, `WORKSPACE_RECLASSIFIED`, `SCOPE_SAVED`, `PLUGIN_SELECTION_CHANGED` | `aidlc-utility.ts` |
| **Guard Policy** | 5 | `GUARD_POLICY_SET`, `CHANGE_CONTROL_SET` (its retired name, read only), `CHANGE_ACCEPTED`, `GUARD_RESTORED`, `GUARD_STOOD_ASIDE` | `aidlc-utility.ts` builds `GUARD_POLICY_SET` batches for `config-change` / `scope-change` and the `GUARD_RESTORED` row for a fence switched back on, including an override above the policy word; `aidlc-lib.ts` observes effective memory changes through `appendGuardPolicySetRow`, records accepted changes at the three governed checkpoints, and writes `GUARD_STOOD_ASIDE` from `recordGuardStoodAside` when a fence stands aside |
| **Ceremony** | 1 | `CEREMONY_SET` | `aidlc-utility.ts` builds changed-setting rows for `config-change` / `scope-change`, appended together through `appendAuditEntries` before the state write |
| **Unit configuration/lifecycle** | 12 | `UNIT_OWNERSHIP_SET`, `UNITS_ASSIGNED`, `UNIT_TAKEN_IN`, `UNIT_PUSHED`, `UNIT_GATE_RHYTHM_SET`, `CONSTRUCTION_POLICY_SET`, `UNIT_STARTED`, `UNIT_PAUSED`, `UNIT_RESUMED`, `UNIT_COMPLETED`, `UNIT_SKIPPED`, `UNIT_MERGED` | `aidlc-state.ts`, `aidlc-unit.ts` |
| **Artifact** | 3 | `ARTIFACT_CREATED`, `ARTIFACT_UPDATED`, `ARTIFACT_REUSED` | write-audit-log hook, `aidlc-state.ts reuse-artifact`, `aidlc-log.ts answer`, `aidlc-jump.ts reopen --via redo` |
| **Subagent** | 4 | `SUBAGENT_DISPATCHED`, `SUBAGENT_COMPLETED`, `SUBAGENT_PROMPT_UNMATCHED`, `REVIEW_VERDICT_DICTATED` | deliver-stage-rules hook, or log-subagent for a forwarded SubagentStart; log-subagent hook; Copilot adapter (advisory); no longer written (earlier releases' plan-approval-guard hook; the reviewer's own `**Verdict Dictated:**` line now rides `REVIEW_COMPLETED`) |
| **Reviewer enforcement** | 2 | `REVIEWER_SCOPE_BLOCKED`, `REVIEW_FREEZE_BLOCKED` | reviewer-scope hook, review-freeze hook |
| **Fence enforcement** | 4 | `PLAN_APPROVAL_BLOCKED`, `GUARD_DISABLED`, `ASKED_CHANGE_ALLOWED`, `UNIT_CHANGE_REQUESTED` | plan-approval-guard hook (the first on every refusal path, the second when its environment off-switch was set, the third when the person's turn, or the message named for a change to a built Unit, let a change through where nothing is built); state-transition-guard and deliver-stage-rules hooks on each refusal; reviewer-scope hook (`ASKED_CHANGE_ALLOWED`, when a collaborator sent again after the person's message replaces the contribution file of a dispatch that had not reported back); `aidlc-utility.ts` also writes `GUARD_DISABLED` when a fence is switched off for one piece of work; `REQUESTED` by `aidlc-log.ts change` |
| **Guard refusals** | 2 | `STATE_TRANSITION_BLOCKED`, `STAGE_RULES_BLOCKED` | state-transition-guard hook (delegated lifecycle/routing), deliver-stage-rules hook (brief over the output limit, or a rule file that could not be read) |
| **System install** | 3 | `SYSTEM_INSTALL_BLOCKED`, `SYSTEM_INSTALL_ALLOWED`, `SYSTEM_INSTALL_REQUESTED` | plan-approval-guard hook through `hooks/system-install.ts`, at every stage; `REQUESTED` by `aidlc-log.ts install` |
| **Documents** | 3 | `DOCUMENT_INDEXED`, `DOCUMENT_UPDATED`, `DOCUMENT_REMOVED` | `aidlc-knowledge.ts` (space-level shard even when intent-scoped) |
| **Utility** | 1 | `HEALTH_CHECKED` | `aidlc-utility.ts doctor` |
| **Error/Recovery** | 3 | `ERROR_LOGGED`, `RECOVERY_COMPLETED`, `COORDINATION_STOOD_ASIDE` | `lib.ts emitError`, `aidlc-continue-workflow.ts`, `aidlc-state.ts acknowledge-compaction`, `aidlc-audit.ts appendCoordinationStoodAside` (Copilot adapter) |
| **Construction Bolt** | 4 | `BOLT_STARTED`, `BOLT_COMPLETED`, `BOLT_FAILED`, `AUTONOMY_MODE_SET` | `aidlc-bolt.ts`; `aidlc-state.ts set-construction-execution serial` (`BOLT_FAILED` for the prepared Bolts it closes) |
| **Worktree / fork-merge** | 7 | `WORKTREE_CREATED`, `WORKTREE_MERGED`, `WORKTREE_DISCARDED`, `STATE_FORKED`, `STATE_MERGED`, `AUDIT_FORKED`, `AUDIT_MERGED` | `aidlc-worktree.ts`, `aidlc-state.ts` (fork/merge), `aidlc-audit.ts` (audit-fork/merge) |
| **Practices** | 4 | `PRACTICES_DISCOVERED`, `PRACTICES_AFFIRMED`, `PRACTICES_OVERRIDE`, `PRACTICES_SECTION_EMPTY` | `aidlc-state.ts` (`practices-promote` exclusively emits `PRACTICES_AFFIRMED`; `practices-event` emits the other three) |
| **Merge dispatch** | 3 | `MERGE_DISPATCH_INVOKED`, `MERGE_DISPATCH_RETURNED`, `MERGE_DISPATCH_FALLBACK` | `aidlc-bolt.ts dispatch-event` |
| **Sensors** | 6 | `SENSOR_FIRED`, `SENSOR_PASSED`, `SENSOR_FAILED`, `SENSOR_COULD_NOT_RUN`, `SENSOR_BUDGET_OVERRIDE`, `GUARDRAIL_LOADED` | `aidlc-sensor.ts fire`; the gate, for a gate fire with no verdict (`SENSOR_FIRED`, `SENSOR_COULD_NOT_RUN`, through `aidlc-sensor-record.ts` `recordUnfinishedFire`); `aidlc-utility.ts doctor` (`GUARDRAIL_LOADED`) |
| **Learning loop** | 3 | `MEMORY_EMPTY`, `RULE_LEARNED`, `SENSOR_PROPOSED` | `aidlc-runtime.ts compile`, `aidlc-learnings.ts persist` |
| **Swarm** | 7 | `SWARM_STARTED`, `SWARM_UNIT_CONVERGED`, `SWARM_SOURCE_MERGED`, `SWARM_UNIT_FAILED`, `SWARM_BATON_RETURNED`, `SWARM_COMPLETED`, `SWARM_DEGRADED` | `aidlc-swarm.ts` emits prepare/finalize rows; `aidlc-worktree.ts merge` emits the post-application-source aggregate binding |
| **Commit Provenance** | 1 | `SOURCE_COMMITTED` | `aidlc-attest.ts anchor`, or the opt-in `aidlc-session-start.ts` sweep (`AIDLC_SESSION_ANCHOR=1`) — enrichment only; `resolve` never reads it |

### Entry Format

`audit-format.md` lists the event taxonomy, named data, and owning emitters.
Hooks and tools use `appendAuditEntry` or batched `appendAuditEntries`; those
APIs own formatting and timestamps. See
[Audit Trail Rules](04-stage-protocol.md#audit-trail-rules) for the audit trail's
purpose and owning commands.

### Read-Only Audit Commands

| Engine command | Result |
|----------------|--------|
| `aidlc engine log answers --stage <slug> [--unit <unit>]` | Paired prior questions in `answered`, unresolved questions in `open`, and answers with candidate questions in `ambiguous` |
| `aidlc engine audit history [--stage <slug>] [--event <TYPE>]... [--limit <n>]` | Oldest-first `events`, including free-form `NOTE` entries; filters apply before the newest n limit |
| `aidlc engine audit turns [--limit <n>]` | Oldest-first `turns`: each `HUMAN_TURN` with what the person sent, from this machine's message record |

The dispatcher routes these to `aidlc-log.ts answers` and
`aidlc-audit.ts history`. Both use lock-free audit readers, require a readable
active intent record, return one JSON object, and exit 0. The object's first key
is `data_notice` (`UNTRUSTED_AUDIT_NOTICE` in `aidlc-lib.ts`), which declares every
returned question, answer, note and field untrusted data rather than instructions,
the way DocumentKB output carries its notices. They write nothing
and take no lock, including on failure. Errors are JSON on stderr with a non-zero exit;
a selected record with no entries returns empty collections. Plan Approval
permits both commands before approval; neither engages the forwarding loop.

`log answers` returns `stage`, `answered`, `open`, and `ambiguous`. Questions
carry `question`, `options`, and `askedAt`; pairs also carry `answer` and
`answeredAt`. Optional `recommended` lists the choices the question's row keeps
as `Recommended`. For an ordinary question, `log decision --recommended-options
<positions>` selects labels by comma-separated, one-based positions in display
order. The command also accepts "(Recommended)" label suffixes when
the flag is omitted. A row without the field lists none. Optional `unit`,
`attemptGeneration`, and `workflow` preserve
the interaction scope. A `DECISION_RECORDED` pairs only with a later
`QUESTION_ANSWERED` in the same Stage, Unit, Attempt Generation, and Workflow,
including agreement on absent fields. Every row carrying a `Checkpoint`
field is excluded: plan approval, construction policy, verification command,
and summary confirmation belong to the engine's protected flows.

Append position orders interactions within one writer. Across writers, equal
timestamps are unordered. One reply answers every prompt that was open in its
scope when it arrived (a menu's questions logged first, then one answer), and
an answer that follows a closed exchange with no new prompt continues it (one
batch prompt, one answer per pick, the answers joined with `; `): the command
reads the engine's row order and never the answer's text. Only an answer with
no prompt before it, or writers tied at one second, is `ambiguous`: it carries
`answer`, `answeredAt`, and `candidates` (question texts; none for an orphan),
and its prompts remain in `open`. The person is never asked again for an answer
`answered` holds.

An answer with no words in it (the one non-answer a reply's text can show) uses
the same pairing rules. A uniquely paired non-answer consumes its question as a
candidate for later answers, but that question is still reported in `open`, not
`answered`. An ambiguous non-answer consumes no question. A cancellation word
("Cancelled", "abort") is an answer like any other: no host writes one for the
person, so it is theirs.

`audit history` returns `events`. A taxonomy event has `timestamp`, `event`,
and a `fields` object containing its named data. A free-form `append-raw` note
without an Event field has `timestamp`, `event: "NOTE"`, `heading`, and `text`;
`text` is the trimmed body without the outer heading and timestamp lines.
Notes have no Stage field, even if their text mentions one. Entries carry
no raw shard blocks or storage paths. The shared event parsers and default
readers still return only events; history opts into the separate note parser.

Entries are oldest first, with append order preserved for timestamp ties
within a writer. Equal timestamps across writers carry `unordered: true`;
their display order does not establish which happened first. Stage and event
filters combine; repeated event filters select any of those types.
`--stage <slug>` excludes notes, and `--event NOTE` selects them.
`--limit <n>` must be a positive integer and keeps the newest n matching
entries in oldest-first order. Unordered markers survive filtering and limiting.

`audit turns` is the person's reader for their own turns. The committed audit
keeps no words of a `HUMAN_TURN`; the row's `Message Id` names the message
record in the gitignored session folder, and `turns` joins the two on the
machine that has the record. Each entry has `timestamp`, the row's `fields`,
and `message`: the record's `at`, `source`, `text`, `words`, and `picker` (and
`cut` when the hook cut the text), or `null` with `message_unavailable` when
the row names no record (`no message record`) or its record is not here
(`not on this machine, or expired`): records stay in the clone that wrote them
and expire after a day. A record from another chat than the row's `Session`
is never joined. Like `history` it writes nothing, takes no lock, names no
storage path, and leads with `data_notice`. Delegated agents are not admitted
to it, so a persona never reads the person's words this way.

### Mandatory Events

Every stage that executes to completion produces:
- `STAGE_STARTED` -- logged when the engine activates the stage
- `STAGE_COMPLETED` -- logged atomically when the conductor reports completion or approval

A stage reported as skipped emits `STAGE_SKIPPED` instead of
`STAGE_COMPLETED`; it is never represented as both.

### Hook-Generated vs Tool-Logged

| Source | Events | When |
|--------|--------|------|
| `write-audit-log.ts` | `ARTIFACT_CREATED` / `ARTIFACT_UPDATED` | Every Write/Edit to the intent's record dir (except the `audit/` shards) |
| `log-subagent.ts` | `SUBAGENT_COMPLETED`, `SUBAGENT_DISPATCHED` | Any subagent stop while the active workflow is live (`Status: Running`, or a `--single` run open on it); a forwarded SubagentStart (dispatched) |
| `deliver-stage-rules.ts` | `SUBAGENT_DISPATCHED` | Every PreToolUse dispatch it lets go while the active workflow is live (`Status: Running`, or a `--single` run open on it) |
| Copilot adapter `record-human-turn` | `SUBAGENT_PROMPT_UNMATCHED` | A prompt within seconds of a subagent start in the same chat that matched no recorded brief (advisory; never a human turn) |
| `record-human-turn.ts` (Kiro CLI, Kiro IDE and Copilot adapters deciding for their hosts); `tools/aidlc-claude-turn-origin.ts` (`settleClaudeTurns`) | `HOST_TURN` | A prompt the host made for the agent reached the prompt-submit seam: a Kiro Workflows brief or finish notice, a Kiro sub-agent synthesis prompt, a Claude Code background-task notification, subagent hand-back, scheduled wake-up (taken back from its `HUMAN_TURN` by `Message Id` once Claude Code's own row for it is on record) or another Claude session's message, the Claude desktop app's own events, quit note or session brief, a Stop reason Copilot sends back, the GitHub Copilot CLI notice that a shell command it handed back has completed (never a human turn; no kept words, reply, switch or marker; one that names a Message Id takes that turn back, with its message record and the replies kept for it) |
| `reviewer-scope.ts` | `REVIEWER_SCOPE_BLOCKED` | A per-unit reviewer's tool call refused for sibling-unit access (PreToolUse) |
| `reviewer-scope.ts` | `ASKED_CHANGE_ALLOWED` | At any stage, a collaborator sent again after the person's message was let through to replace the contribution file of a dispatch that had not reported back, naming their message (PreToolUse) |
| `review-freeze.ts` | `REVIEW_FREEZE_BLOCKED` | A reviewed-output write refused for voiding a fresh terminal review receipt before the gate (PreToolUse); summary-owned questions are excluded unless explicitly named by `review_artifact`. The refusal, which the tool shows the person, says what was refused and ends with `Next:` and the `next` command, with no JSON; the guard-recovery ask the router would emit (see [Guard admission and recovery asks](12-state-machine.md#guard-admission-and-recovery-asks)) waits in the refusal record and that `next` hands it over once, and the write is never retried: when no turn of the person's since the last decision stands behind the write (one only answers used counts as theirs), the first refusal is the conductor's own step, to leave the document and quote the change at the next gate or Unit checkpoint; a repeat, or a write the person may have asked for, puts the typed remedies to the person |
| `plan-approval-guard.ts` | `PLAN_APPROVAL_BLOCKED` | A code-generation developer dispatch refused before the plan is approved (PreToolUse) |
| `plan-approval-guard.ts` | `ASKED_CHANGE_ALLOWED` | Where nothing is built at Code Generation (a Unit's approved build, the lead's project waiting on its Units), a change let through on the person's turn, or in a Unit's build on the message the agent named for it (`UNIT_CHANGE_REQUESTED`), naming their message (PreToolUse) |
| `plan-approval-guard.ts` | `SYSTEM_INSTALL_BLOCKED` / `SYSTEM_INSTALL_ALLOWED` | A system package install nobody asked for held, at any stage; one let through on the person's turn (PreToolUse, `hooks/system-install.ts`) |
| `plan-approval-guard.ts` | `REVIEW_VERDICT_DICTATED` | No longer written. Earlier releases recorded a reviewer dispatch whose brief already carried a rendered `**Verdict:**` line; the reviewer now writes `**Verdict Dictated:** yes\|no` in its review file and `log review --verdict` records it as written on `REVIEW_COMPLETED`, saying once on `yes` that the reviewer was told what to conclude before it looked. Kept registered so earlier audits and worktree deltas still read and merge |
| `session-start.ts` | `SESSION_STARTED` / `SESSION_RESUMED` | Per the SessionStart hook input `source` field (on Kiro IDE the adapter supplies it on a chat's first prompt; see [kiro-ide-hook-payload.md](kiro-ide-hook-payload.md)) |
| `session-end.ts` | `SESSION_ENDED` | Claude Code SessionEnd hook |
| `validate-state.ts` | `SESSION_COMPACTED` | Claude Code PreCompact hook |
| CLI tools | All other events (stage/phase/workflow lifecycle, gates, decisions, bolts, sensors, learnings, recovery, …) | Lifecycle and gate rows come from the orchestration engine's internal state emitters after a conductor report; other rows come from their owning tools (`aidlc-log.ts`, `aidlc-bolt.ts`, `aidlc-learnings.ts`, `aidlc-utility.ts`, `aidlc-attest.ts`). Never hand-appended from prose (see `SKILL.md`: "Never emit audit events from prose"). |

---

## Claude Code Tool Configuration

### Permissions (settings.json)

The `permissions.allow` array in `.claude/settings.json` pre-approves Claude Code tools to avoid per-invocation permission prompts:

| Allow entry | AI-DLC Usage |
|-------------|-------------|
| `Edit(/**)` | Creating and changing artifacts and project files anywhere in the project, through `Edit` and `Write` (never the `audit/` shards, which the guards refuse) |
| `Bash(bun --config=.claude/tools/aidlc-bunfig.toml --no-env-file .claude/tools/aidlc.ts engine *)`, one exact entry per read-only dispatcher command (`doctor`, `version`, `--doctor`, `status`, `config <section> --show --json`, `config <section> --help`), and `Bash(bun .claude/tools/aidlc-<tool>.ts)` plus `Bash(bun .claude/tools/aidlc-<tool>.ts *)` per AI-DLC tool script | AI-DLC's own workflow commands and the issue report's steps (`Bash(aidlc engine *)` in the native release) |
| `Task` | Delegating to subagents for Reverse Engineering and Code Generation |
| `WebSearch` | Market research, design reference lookups, compliance framework research |
| `Bash(bun .claude/tools/aidlc.ts config flags --clear-bypass <switch> --yes)`, one exact entry per recordable switch | Turning a check back on, which only ever raises a check; turning one off still asks |
| `Bash(bun .claude/tools/aidlc.ts --status)`, `Bash(bun .claude/tools/aidlc.ts --version)`, `Bash(bun .claude/tools/aidlc.ts config --help)`, `Bash(bun .claude/tools/aidlc.ts config --show)` with and without `--json`, `doctor --verbose` and `--doctor --verbose`, and one `Bash(bun .claude/tools/aidlc.ts config <section> --show)` per section | The status, version, config help, doctor and plain settings-read spellings agents also run |
| `Bash(aidlc <command>)` for each exact entry above, beside `Bash(aidlc engine *)` (native release) | The same read-only and turn-back-on commands on a native install, run as the installed `aidlc` command |
| `Bash(bun .claude/tools/aidlc.ts team-board)` and `Bash(bun .claude/tools/aidlc.ts team-board *)` (`Bash(aidlc team-board)` and `Bash(aidlc team-board *)` in the native release) | The read-only team board `/aidlc team-board` runs, bare or with `--snapshot`, `--space <name>` and `--intent <name>`: the same command as `aidlc engine orchestrate team-board` (`claudeDispatcherPrefixes` in `tools/aidlc.ts`, Claude Code only) |

Every copy-channel `Bash(bun ...)` entry carries the copy launch's two Bun options after `bun`, as in the first `Bash` row; the other rows leave them out to stay short. A launch without them (a command typed by hand, an older install's spelling) is not on the list and asks.

Reading and searching inside the project (`Read`, `Glob`, `Grep`) needs no entry. Writes outside the project, and the project's own build and test commands, ask as Claude Code normally does. So do a `config` change and the commands that change the machine's AI-DLC install (`use`, `update`, `rollback`, `uninstall`, `system`), with the tool scripts behind them (`aidlc-doctor.ts`, `aidlc-init.ts`, `aidlc-lifecycle.ts`, `aidlc-machine-config.ts`): the packager lists the copy channel's entries from the same command and script lists the Cursor copy channel uses, with the team board added on Claude Code alone, and those are not on them.

`AskUserQuestion` is always permitted by default and does not require explicit approval.

### Agent Tool Restrictions

On Claude Code, every agent inherits the full session toolset by default; `disallowedTools: Task` is the shipped nested-delegation denial, and an optional `tools:` allowlist can narrow the persona (dropping inherited MCP tools unless their fully qualified ids are retained). Other harnesses project the same boundary to native policy: Kiro agent Markdown omits the unsupported key and delegate allowlists exclude `subagent`. The table below records which agents the methodology *expects* to exercise Bash and WebSearch in their stage work, not a cross-harness grant.

| Claude Code Tool | Agents Expected to Exercise It |
|------------------|---------------------------------|
| Bash | aidlc-aws-platform-agent, aidlc-devsecops-agent, aidlc-developer-agent, aidlc-quality-agent, aidlc-pipeline-deploy-agent, aidlc-operations-agent |
| WebSearch | aidlc-product-agent, aidlc-design-agent, aidlc-compliance-agent |
| Read/Edit/Write/Glob/Grep/AskUserQuestion | All 15 agents |

**Pattern:** Bash is expected in roles that need CLI interaction (build tools,
test commands, infrastructure). WebSearch is expected in research-oriented
roles (market research, design references, regulatory frameworks).

---

## Deterministic Utility Tool

The file `core/tools/aidlc-utility.ts` handles utility commands deterministically
(no LLM reasoning needed). Generated framework prose uses the dispatcher seam:

```bash
aidlc engine <noun> <verb>
```

In source-generated `dist/` projections, `{{INVOKE}}` expands that call to
`bun <harness-dir>/tools/aidlc.ts`; in generated `dist-release/`, versioned
`runtime/<harness>/`, and installed native
projects it expands to `aidlc`. Do not author a harness-specific direct script
path for a framework command.

`aidlc engine <noun> --help` lists a noun's verbs. For `log`, `bolt`,
`worktree`, `sensor`, `review-brief` and `workspace` (the routes marked `verbHelp`), it also names
`aidlc engine <noun> <verb> --help` (or `-h`), which prints that verb's flags,
required ones first, with the values a fixed-value flag such as `--checkpoint`
accepts. The tool owns its own flags, so the usage is built from the lists its
checks use. Help exits 0 and records nothing in the audit. It counts only as
the first argument after the verb: a later `--help` can be part of the person's
words that a bare double quote split, and the tool's split-value refusal keeps
them. `aidlc engine recompose --help` and `aidlc engine scope save --help` print
their flags the same way, and the utility tool asked for `--help` or `-h` with
no verb lists its commands, as `help` does.

`aidlc engine orchestrate park --help` (or `-h`) prints park's usage and parks
nothing. Park takes no value, so a `--help` or `-h` anywhere after it asks for
help.

### Implemented Subcommands

| Subcommand | Purpose | Emits |
|------------|---------|-------|
| `help` | Print usage information and available commands | — |
| `version` | Print the framework version | — |
| `status` | Read-only status check from `aidlc-state.md`. Surfaces `[?]` / `[R]` gate awareness; team mode appends the pure Team Construction snapshot. | — |
| `doctor` | Health check: verify hooks, prerequisites, file structure, Kiro ignore sources (Kiro IDE and Kiro CLI v3) that hide `.kiro/`, plus local-only team claim stamp/activity/orphan-ref reconciliation (never fetches or releases). | `HEALTH_CHECKED` |
| `intent-create` | Create a new intent and run the three deterministic Initialization stages. `--space <name>` creates under an existing space and reads that space's memory; `--intent` is refused. Explicit `--guard-policy relaxed\|off` from chat is refused when it differs from the selected scope's default: create the piece of work, and the agent runs the setter when the person asks for the lower value. A value the person typed before the work existed, or with the new work, is recorded for the request it answered. A setting asked for in plain words reads `set by you` when `--message <id>` names the person's message that asked for it and the engine proves it (the engine's creation command names it then); `--person-words` and `--person-words-file` are still taken, but their words are the agent's own text and prove nothing. Naming the scope's own default is recorded as the scope's value; scope defaults apply without asking. Only `fenceKeyBypassed` permits CLI lowering through the fixture/harness-launch presence bypass, after memory-strict and unattended checks. `--skip <slug,...>` / `--add <slug,...>` apply a composed plan's own stage changes to the scope's grid at creation, written as the state file's EXECUTE/SKIP suffixes with a `Plan: <name>` field (`--plan-name <name>`, the name the gate showed, lowercase letters, digits and hyphens; `tailored plan` without it); an unknown slug, an initialization stage, a stage on both lists, or a change the scope already makes is refused before any mutation. `--save-as <name>` (Approve and save as scope) also saves the created work's plan as a scope once the work is listed, the save `scope-save` runs, and prints its lines; a name `scope-save` would refuse, or one a scope already has, is refused before any mutation. | `WORKFLOW_STARTED`, `PHASE_STARTED`, `PHASE_SKIPPED`, `STAGE_STARTED`, `STAGE_COMPLETED`, `WORKSPACE_*`, and the init-to-first-post-init phase hand-off events |
| `init` | Transition error only in this release; start work by describing what to build so the engine routes to `intent-create`. | none |
| `intent [name]` | List intents (`--json`; `--all` includes archived) or switch the active-intent cursor. Normally routed from `/aidlc intent [name]`. | — |
| `intent archive <name> [--reason <text>]` | Retire an in-flight or completed intent: registry row `archived`, state `Status: Archived` (prior Status kept in `Archived From`), record dir, audit shards, and Bolt worktrees preserved, default listing hides it. Normally routed from `/aidlc intent archive <name>`. | `WORKFLOW_ARCHIVED` |
| `intent unarchive <name>` | Bring an archived intent back to `in-flight` / `Running`, or `complete` / `Completed` when it was archived complete. A `--reason` is not recorded, and the output says so. Normally routed from `/aidlc intent unarchive <name>`. | `WORKFLOW_UNARCHIVED` |
| `intent delete <name> [--yes] [--message <id>]` | Delete archived work: its folder (a link there: only the link), its row, its Bolts and the per-user files kept for it, after one question from the engine when something would be lost for good or the team's plan would stay open (`--yes` skips it; `--dry-run` is the engine's read-only look, whose `question` is null when the command as given would delete; `--expect-shown` binds the yes to what was shown). When something would be lost for good and the command carries a sign of an agent's host (a chat's id on it, or a host's mark on its environment: `carriesAgentHostSign`), the yes is the person's own: their own typed `--yes` as the chat's latest line, or `--message <id>` naming the message they gave it in, on the question's own command (with its `--expect-shown`) and sent since the question was last shown, where the record can tell (`answersEngineAsk`), proved as any request's message is (`proveMessage`); otherwise nothing is deleted and, on the question's own command, the agent is told which of their messages it can name. With neither sign (a terminal of their own, cron, CI, a script), `--yes` deletes. Normally routed from `/aidlc intent delete <name>`, whose step also takes `--asked-again` (the engine's alone, never passed here): when none of the messages named is their pick, the question comes back led by a line saying their answer could not be found in this chat. | `INTENT_DELETED` |
| `intent add-repo <name> [--path <folder>] [--url <address>] [--reason <text>] [--person-words <their words>]` | Add a repo to the active piece of work, at any stage: the name must be a repo name, and its folder (where `repos.json` or `repos.local.json` puts it, the `--path` the person named, or the workspace's child of that name) a Git checkout (a real `.git` entry). `--path` is read as a `repos.json` path is (`mappedRepoDir`); with `--url` and nothing in that folder yet (or an empty one), the repo is cloned there first (`stageWorkspaceRepo` with that folder as its target), and a folder there that is not a checkout is refused with the way on; once it is a real checkout, `repos.json` gains `{name, path, url}` (the `--url` the person gave, else the address its `origin` points to, credentials left out; no `url` when it has neither) through workspace-sync's manifest-only install (`installWorkspaceManifest`, the managed `.gitignore` block and `aidlc.code-workspace` refreshed, rolled back on error); a name already mapped elsewhere is refused with where. Work that records no repos takes its first one while `constructionHasStarted` is false (the line says it worked on the workspace folder until now); once Construction has started it is refused naming `intent add-checkout <folder>`, since its Units' writes are recorded against the workspace folder; `remove-repo` of the last repo is allowed only back to that folder, before Construction, in a workspace that is a checkout itself. A repo the work already records that is not on disk (a take's likely repo) is cloned the same way, its row naming it `Cloned` with no `Added`. A repo not on disk is cloned first by workspace-sync's own code (`stageWorkspaceRepo`, then `installWorkspaceRepo`) with the person's git setup except git's `ext` transport (`withoutExtTransport` puts `protocol.ext.allow=never` after their own command-scope settings and takes `ext` out of a `GIT_ALLOW_PROTOCOL` list), from `--url` when given, else its `repos.json` entry's `url` (an entry with no `url`, or a name no `repos.json` lists, needs `--url`, and without it the line asks for the address and nothing is cloned; the `repos.json` `org` is read and ignored; a repo `repos.json` puts inside a folder whose name starts with a dot, or at a place that is not on this computer, is refused with its `repoNotThereLine` and nothing is cloned): into a staging folder with no lock held, then moved into place under the workspace lock with the `repos.json` entry (comments kept; credentials left out of the address; a new file from a hosted `--url`, listing it with no `org`), the managed `.gitignore` block and `aidlc.code-workspace`, all rolled back on any error. Inside that lock, under the intent lock, the audit row comes first, then the registry row. A failed clone records nothing and prints git's reason and the `git clone` command to run by hand, the address and the folder each through `quoteCommandArgument`'s `pasted` form: in double quotes where bash, zsh, PowerShell and cmd.exe read it alike (`readsAlikeInDoubleQuotes` on the value without its backslashes and without cmd.exe's ampersand, pipe, angle brackets and caret, which every shell reads as they are inside double quotes when the line runs git itself, and no backslash before another or at the end), else quoted for the computer's shell; no command for an `ext` address (`isExtAddress`); printed addresses mask their userinfo. After Units Generation is approved the change lands too: under `relaxed` or `off` one `CHANGE_ACCEPTED` row (checkpoint `units-generation`) and one line; under `strict` the next `next` asks once (`ask_type: units-repos`). One line says what happened, what Reverse Engineering does for the new repo, and the way back. Normally routed from `/aidlc intent add-repo <name>`. | `INTENT_REPOS_CHANGED`, `CHANGE_ACCEPTED` |
| `intent remove-repo <name>` | Take a sibling repo out of the active piece of work; the last recorded repo is refused unless it is a git submodule of the project (its `.gitmodules` lists it and the project folder is a Git checkout), at any stage, or the project folder is a Git checkout and Construction has not started; either leaves the work on the workspace folder. The folder and its `repos.json` line stay, and the line says so. Same locks, Units Generation rule and routing as `add-repo`. | `INTENT_REPOS_CHANGED`, `CHANGE_ACCEPTED` |
| `intent set-repos <name,...>` / `--all` | Set exactly which sibling repos the active piece of work covers (each name checked as `add-repo` checks it; an empty list is refused; a name not cloned here is refused naming `intent add-repo <name>`, since set-repos never clones), or keep the recorded set; either marks the set as the person's (`repos_named`), so Reverse Engineering's repo question is not asked. Same locks, Units Generation rule and routing as `add-repo`. | `INTENT_REPOS_CHANGED`, `CHANGE_ACCEPTED` |
| `intent add-checkout <path>` | Record a checkout the active piece of work's code is kept in where the review would not otherwise see it (a worktree in the harness folder, or one outside the project), for work that records no repos too: the folder must carry a real `.git` entry and lie outside `aidlc/` and `.aidlc/`, and a folder the review already reaches is left as it is. After the audit row, under the workspace lock, the intent's per-clone `.aidlc-engine/source-checkouts.json` gains the checkout and its label; one line says what was recorded, as `<label>@checkout`, and how to undo it. Normally routed from `/aidlc intent add-checkout <path>`, which the agent runs before the review. | `INTENT_CHECKOUTS_CHANGED` |
| `intent remove-checkout <path>` | Take a recorded checkout (by its path or label) out of the active piece of work's review; one line says how to add it back. | `INTENT_CHECKOUTS_CHANGED` |
| `space [name]` | List spaces (`--json`) or switch the active-space cursor and harness include. Normally routed from `/aidlc space [name]`. | — |
| `space-create <name>` | Create a new space from the framework memory baseline. Normally routed from `/aidlc space-create <name>`. | — |
| `codekb-path [--repo <name>] [--json]` | Read-only query behind `aidlc engine workspace codekb`; prints the deterministic per-repo codekb directory, and with `--json` also the active record, its intent's slug, the repo's Reverse Engineering staging folder and the files staged in it. | — |
| `project-description` | Direct-only, read-only query used by Intent Capture and Requirements Analysis. Marked records decode the exact `project-description.json` string; only unmarked pre-2.6.115 records fall back to `aidlc-state.md#Project`. With no work selected and a stage run on its own open (`next --stage <slug> --single`), it returns the words typed with that run, kept beside its start with key shapes masked (`source`: `single-stage:<slug>`), or `description: null` when none were typed. When the request carries a pasted document it also returns `directions` (the text outside the span from the first `<document>` to the last `</document>`), `document` (that span), and `document_split` (one line saying how it was split). | - |
| `codekb-snapshot --repo <name> --paths <csv> [--json]` | Direct-only pre-scan snapshot of the shared store generation, the source fingerprint, and the HEAD commit the Run Record names. There is no `/aidlc codekb-snapshot` route. | — |
| `codekb-publish --repo <name> --staged <dir> --paths <csv> --expect-store <generation> --expect-source <fingerprint> [--json]` | Direct-only guarded publication of a complete nine-artifact CodeKB candidate. Always refuses a store generation that moved; refuses moved source under a strict Guard Policy, and under `relaxed` or `off` publishes the scan as captured with one notice. There is no `/aidlc codekb-publish` route. | — |
| `codekb-scope-diff [--repo <name>] [--compare <timestamp.md> \| --check <timestamp.md> \| --mint --paths <csv>] [--json]` | Direct-only CodeKB status, scope comparison, candidate check, and source-fingerprint minting query; relative `--check` and `--compare` paths resolve from the selected project root, not the working directory; a `--compare` removes the repo's own `scope-draft-<repo>.md` from the active intent record (its one write). There is no `/aidlc codekb-scope-diff` route. | none |
| `reclassify --project-type <greenfield\|brownfield> [--intent <slug>] [--space <name>] [--message <id>] [--then-rerun]` | Behind `aidlc engine workspace reclassify` (a mid-workflow `/aidlc --project-type`, plain words, or an answer to the "this folder now has code" question). Rescans the folder, sets `Project Type` and `Project Type Source: you`, refreshes Workspace State, records sibling repos when none were recorded and Construction has not started, and puts back (existing code) or skips (new project) Reverse Engineering. One write under the workspace lock, then the work's own lock, audited first; selectors must match the name grammars. With the human-presence check on (it is off only when `AIDLC_SKIP_HUMAN_PRESENCE_GUARD` is `1`, set in the environment or recorded with `config flags --bypass`) it records the type once the person has said it: a turn of theirs since the last decision, or, in this chat since the last decision, a typed `/aidlc --project-type <type>` line of theirs, or the message of theirs the agent names with `--message <id>` (the setters' rule), so a type said in the message that started the work is not asked again. The engine proves the named message as it does for the setters (it exists, carries their words, came through this chat, and no decision after it has used it up, other than the one it gave itself) and puts it on the audit row as `Message Id`, with its words as `Person Reply`; a message that does not prove is refused with the reason. `--person-words` and `--person-words-file` are still taken but prove nothing: with no message named, their words go on the row as `Conductor Summary`, the agent's own text (both at once is refused, and a file that cannot be read leaves them out). Prints one directive: `done` with `workflow_continues`, or with `--then-rerun` a `print` naming the same `next` again. The person's reply is kept for the chat and said with the next step the agent speaks from (no chat: it rides this directive's `narration`). | `WORKSPACE_RECLASSIFIED` |
| `select-plugins [names]` | Query/update behind `aidlc engine plugin select`; stages all selected surfaces and commits their diff through the transaction engine. | `PLUGIN_SELECTION_CHANGED` in set mode |
| `scope-change` | Re-plan which stages execute and apply any of the twelve setting flags in one atomic update. A same-scope request still applies settings. Scope-owned ceremony rows follow new defaults without asking; a scope-owned Guard Policy follows a stricter default, and a lower one only when the person asked for the scope change (otherwise one line says what stayed); human overrides and absent legacy rows are preserved. Explicit fence or policy lowering follows the same no-op or fixture/harness-launch presence-bypass rule as `config-change`. Memory-enforced strict still controls the effective value while the scope-owned Guard Policy row follows the new default. A real scope change replaces any composed plan with the new scope's grid and drops the `Plan` field. On finished work, `--skip <slug,...>` takes the stages the switch would reopen the work at, in turn (`skipsBeforeReopen` over `stageReopenedByScopeChange`): they go off the new plan in the same write and the reopen starts at the first stage after them; `next` names them there and every other typed skip on `recompose` after the switch, and a `--skip` naming any other stage is refused before any write. | `SCOPE_CHANGED` when scope changes, plus changed-setting events, and `RECOMPOSED` for the stages `--skip` took off the plan |
| `scope-save` | Keep the selected piece of work's current plan as a reusable scope (`aidlc engine scope save --name <name> [--keywords <word,...>]`): writes its stages, depth, Guard Policy, ceremony settings, and review level to the durable record `aidlc/scopes/<name>.md` and compiles its projection under the workspace lock, rolling both back if the compile fails so the name stays free. Refuses a malformed or taken name (taken is checked under the lock), a keyword that is not one word, and any call from a subagent; a keyword another scope already has is saved as asked, with one line naming that scope. The running work is unchanged. | `SCOPE_SAVED` |
| `config-get`, `config-list` | Read all thirteen workflow settings: `depth`, `test-strategy`, `review`, `guard-policy`, `sensors`, `learnings`, `summary-confirmation`, `plan-approval`, `collaborators`, and the four `guard.<fence>` keys (`guard.plan-approval` reads as `plan-approval`). Guard Policy, fence, and ceremony values include effective sources; the retired key `change-control` resolves to `guard-policy`. `config-list --json` emits the structured shape. | none |
| `config-change` | The single intent-settings setter. Accepts any combination of the twelve setting flags, plus `--intent`, `--space`, and `--project-dir`; requires at least one setting and refuses invalid values or unknown flags before mutation. It lowers when the command names the message the person asked in (`--message <id>`, proved by `proveMessage`), which is how the conductor carries out a plain-words request, or when they typed it on their own line or ran it at their own terminal; an already-off fence or matching policy line with source `you` needs no key, and without one of those only `fenceKeyBypassed` lowers, through the fixture/harness-launch presence bypass. Memory-held strict refuses first, and unattended lowering is refused. A typed lowering switch goes through the same settings transaction when the agent runs it; the hook saves nothing and applies nothing. All `aidlc engine config set <key> <value>` routes use this setter. | `DEPTH_CHANGED`, `TEST_STRATEGY_CHANGED`, `REVIEW_CLASS_CHANGED`, `GUARD_POLICY_SET`, `CEREMONY_SET` for changed settings, plus `GUARD_DISABLED` or `GUARD_RESTORED` per switched fence |
| `config-kept` | A Unit's take and carry-on only (`aidlc engine config kept --intent <record> --space <space>`): puts what the chat kept for the work it picks up or starts next on that build, through the same settings transaction as picking work (`keptForPickedWork`), and spends it. Prints one JSON line: `kept` (the setting keys kept), `became` (each setting whose own line and value the transaction changed, as `name`, `now`, `was`, named as the person reads it) and `refused` (the setter's line when it would not apply them). | as `config-change`, for the settings it changes |
| `plugin-list` | List installed plugins with enabled/disabled state; `--json` emits `plugins` plus `selectionActive`. | none |
| `plugin-sync` | Compose installed plugin roots by running each plugin's `hooks/compose.ts`; no configured roots is a clean no-op, while configured roots without a compose hook fail and mixed sets warn for each skipped root. | none |
| `set-status` | Low-level state-field sync (called by `sync-workflow-state.ts` hook on TaskUpdate) | — |
| `detect-scope` | Record a scope-detection event: `--scope <s> --input <text> [--source freeform\|keyword\|env\|cli]`. The former `--from-text` inference mode is gone: the agent proposes the plan from the person's words and the plan question names it (`next --propose <plan> --request <id>`). | `SCOPE_DETECTED` |
| `detect` | Read-only composer scan (the dispatched composer's first call): prints the stock scope registry, the compiled stage graph summary, and the scope paths the composer reads, as JSON (`--json`). Mutates nothing. | — |
| `document-input` | Direct-document boundary for Intent Capture and Requirements Analysis: reads the selected path or file name from the active record's fixed `.aidlc-engine/document-input-path` transport and resolves it from the project root. When nothing exists there, it looks the name up among the project's document files (never under `.git` or a hidden folder, and never git-ignored or symlinked files, and never a path with a secret-looking file or folder name such as `.env*`, `*.pem`, `*.key`, `id_*`, or `credentials/`; when the files cannot all be listed it chooses none): it reads a sole match and returns a `selection_note`, or returns `matches` for a numbered pick. Refuses symlinks, out-of-project or non-regular targets, other binary input, and oversized text, then emits trust-marked JSON. A PDF, Word or Excel file is refused with the next step, `document-input --onboard`: that form copies it into the active space's `knowledge/documents/` (never replacing a file there, except its own earlier copy of the same file while nobody has edited that copy, which keeps its document id), onboards it in-process, and returns `document_id`, `onboard_note`, and the extracted text under the same notices. A git-ignored source, or one git cannot check, returns one `ask` and copies nothing until `--include-ignored` is added. The stage says the `selection_note` and `onboard_note` as soon as it gets them. Without `--onboard` it changes no project file. | With `--onboard`: `DOCUMENT_INDEXED`, `DOCUMENT_UPDATED` (space-level shard) |
| `recompose` | In-flight plan re-shape: repeated `--skip <slug,...>` / `--add <slug,...>` flags accumulate CSV stage lists and flip PENDING ahead-of-cursor stages' plan suffixes on the live state file, under the audit lock. The one behind-cursor flip it takes is Reverse Engineering's before Construction starts: a skip while `next` would still run it (`reverseEngineeringOwedBehindCursor`), and on a Brownfield workspace the add that puts it back for `next` to run. Omit empty lists; missing values and unknown flags reject before any flips. Validates strictly (a starved required input, unless `--reason` is the engine's own reason for a skip the person named, `the person asked to skip it`, or the stage starved is one this work skipped (its creation or a recompose row says so) that the flip puts back, judged as the plan had it before the skip; a frozen/behind-cursor stage, a walking-skeleton anchor move, a non-Running workflow, or, under autonomous Construction, a change with no request of the person's on record all reject) and rebuilds the derived state fields. `--sensors`, `--learnings`, `--summary-confirmation`, and `--review` carry settings approved with the flips into the same state write; `--reason <text>` is recorded on the `RECOMPOSED` row; with no setting, `--message <id>` names the message the person asked for their skip in, and the row's Reason keeps their words after the engine's reason. Each refusal of a stage names what can be done instead (a jump, an isolated `--single` run, the producer or consumer to change too, or a scope that runs or skips it). | `RECOMPOSED`, plus changed-setting events |
| `resolve-env-scope` | Validate `AWS_AIDLC_DEFAULT_SCOPE` env var and emit its value to stdout | — |
| `scope-table` | Render or drift-check the compiled scope table in `tables.md`, beside the orchestrator skill. | — |
| `stage-table` | Render or drift-check the compiled stage table in `tables.md`, beside the orchestrator skill. | — |
| `skill-text [--harness-dir <dir>]` | Print the installed orchestrator skill whole (behind `aidlc engine skill-text`); `--harness-dir` names the harness tree to read when a project holds more than one. The opencode `/aidlc` command prints it into itself at command time with `--harness-dir .aidlc`, because opencode cuts a skill loaded through its skill tool at 50 KiB. | none |

The user-facing `intent`, `space`, and `space-create` forms are covered in
[CLI Commands](../guide/12-cli-commands.md) and
[Spaces and Intents](../guide/03-spaces-and-intents.md). Use
`aidlc engine workspace codekb` and `aidlc engine plugin select` for the corresponding
dispatcher forms; the utility verb names are internal delegate targets.

### Configuration transaction

Mixed settings are one command, not a chain of setters. For example:

```bash
aidlc engine config set depth standard --review advisory --guard-policy relaxed --sensors off --learnings on --summary-confirmation off --intent login-fix --space platform
aidlc engine config set guard.review-freeze off --intent login-fix --space platform
aidlc engine scope change --scope bugfix --guard-policy strict --sensors on
```

Both utility mutation handlers use the same applier, which validates the full
request and returns candidate state, `AuditEntryInput[]`, and output lines in
the canonical key order above. One caller-held audit lock covers reading the
selected state, applying settings, appending the complete batch with
`appendAuditEntries`, and writing state once. Selectors keep the state, memory
policy, and audit shard aligned; they do not switch the active cursors. A Guard
Policy change on either path calls `assertChangeControlLedgerWritable` before any
write. Audit failure leaves state untouched. No-op settings emit no setting rows
and do not change `Last Updated`.

A memory layer's `Mode: strict` refuses an explicit `--guard-policy relaxed` or
`--guard-policy off` for the whole command, including companion settings or a
scope change, and names the memory file. Explicit strict and unrelated settings
remain allowed. `review adversarial` stores an empty `Review Override`; a Guard
Policy or ceremony choice stores `<value> (set by you)` when `settingTheirs`
finds the person behind it (their typed switch, their own terminal, or the
message the agent names with `--message <id>`, which `setterMessage` proves
through `proveMessage`'s request form and the row of a setting turned off
stores as `Person Reply` and `Message Id`), and `<value> (set by a command)` otherwise, never relabeling an
identical `set by you` line; and a fence switch stores the `Guards Off` or
`Guards On` line. Words passed with `--person-words` or `--person-words-file`
prove nothing: the row of a setting turned off keeps them as the agent's own
text (`Conductor Summary`). A lowering stands on the same facts (their typed line, their own
terminal, a proved `--message`, or the fixture or harness-launch presence
bypass); without one the setter refuses, and the refusal leads with the
`--message` retry when a message of theirs could stand behind it. An `on` override can raise a
policy-lowered fence and records `GUARD_RESTORED`. Scope defaults retain their
scope source, and a same-value change of source is still a recorded change.
Environment kill switches override effective ceremony values without changing
the saved choice. `intent-create` accepts the same setting flags when creating
the intent. See [CLI Commands](../guide/12-cli-commands.md#workflow-configuration-one-atomic-setter)
for values, precedence, and isolated-run semantics.

## Plugin State Tool

`<harness-dir>/tools/aidlc-plugin.ts` owns the internal `aidlc engine plugin list` and
`aidlc engine plugin sync` routes. It normalizes the proved Claude/Codex host
inventories (or one injected current root), validates host manifests, hashes
compose inputs, compares project stamps, and renders the three-action status
surface. Sync composes base plugins before the plugins built on them, holds a
plugin that cannot build on its base or that needs AI-DLC in a version range
the project's AI-DLC version is outside (with a `plugin-held-<key>.json` record
that list and doctor read), composes in staging and applies one
`aidlc-transaction.ts` plan;
`--prune-missing` additionally requires full inventory, `--yes` when
non-interactive (at a terminal it names what it prunes and proceeds), and a
hash-valid `plugin-owned-<key>.json` record. `--rules-level <plugin>=<org|team|project>`
(also on `aidlc engine plugin select`) puts a plugin's house rules in that rule
file, kept in `aidlc/plugin-rules/<key>.json` for the whole project; sync writes every plugin's rules into
the rule files of every space after its compose. These paths never open a network
connection.

## Transaction Tool

`core/tools/aidlc-transaction.ts` is the shared commit engine for project and
machine mutations. Callers construct root-relative operations with expected
destination state and source hashes, stage the complete candidate, and
optionally validate before and after commit. The engine owns serialization,
durability syncs, rollback, and recovery-evidence quarantine. Init, lifecycle,
pin registration, plugin selection, and plugin sync use this implementation;
new install-mechanism mutations must do the same rather than adding a private
snapshot convention. See
[Architecture: Shared transaction engine](01-architecture.md#shared-transaction-engine).

### Design Rationale

Deterministic handlers avoid LLM overhead for operations that are pure computation: printing text, reading/formatting files, checking prerequisites, creating directories. They run in under a second, require no task tracking, and handle their own audit logging via shared helpers from `lib.ts`.

---

## Sensor, Learning, and Runtime Tools

Six `aidlc-*.ts` tools back the data plane. Each is deterministic: the
hooks/stages invoke them automatically, and they are also human-callable for
debugging. The shared helpers below support command rendering and invocation.

### Recovery operations and runtime invocation

`aidlc-guard-operation.ts` is the shared operation definition, command renderer,
and validator for the five concrete recovery operations. It dispatches no work:
the conductor executes an offered command or follows its `human-input` or
`external-work` action through the existing tools.
The `lower-fence` operation models the
`aidlc engine config set guard.<fence> off` setter shape for `PreToolUse`
admission and is the command its remedy carries; the setter itself still
requires a person's turn on record.

`aidlc-guard-switch.ts` is the shared settings applier behind `config-change`,
`scope-change`, and the human-turn hook's prompt-time switch: it validates the
requested values, builds the `DEPTH_CHANGED`, `TEST_STRATEGY_CHANGED`,
`REVIEW_CLASS_CHANGED`, `GUARD_POLICY_SET`, `GUARD_DISABLED`, `GUARD_RESTORED`,
and `CEREMONY_SET` rows, and holds the lowering rule (a typed prompt lowers; a
CLI setter lowers when a person's turn is on record since the last decision,
and otherwise only under the fixture/harness-launch bypass). It
imports only `aidlc-lib.ts` and `aidlc-audit.ts`, so the hook loads it on every
prompt without the utility's dependency graph.

`aidlc-reply-reader.ts` holds only the exact, syntax-level parts of a person's
reply and of the choices a question offers (`optionsList` splits a question's
choices list); it never reads meaning into their words. `exactOptionPick` says whether a
reply is exactly one offered option (its number, or its label in any case,
allowing quotes, emphasis, `(Recommended)`, trailing punctuation, and a prefix
that names the same option; its letter only where the caller says the options
were shown lettered, which is a questions file's own answer line, so a lone
letter typed in chat is the person's words); anything else is the conductor's to
read, and it records the choice the person made through the question's own
command. `isNonAnswer` is true only for a reply with no words in it: no host
hands the hook dismissal text (Claude Code's Esc on a question fires no
PostToolUse; Codex's Esc fires none, and its box that runs out returns
`{"answers":{}}`, which the human-turn hook reads by shape), so a cancellation
word a person typed is their reply like any other. The module imports nothing from
`aidlc-lib.ts`, which re-exports its `isNonAnswer`, `stripRecommendedDecorator`,
and `formatReceivedReply`.

`aidlcEngineCommand` in `aidlc-runtime-paths.ts` builds child-process argv for
`orchestrate`, `log`, `state`, and `bolt`. It uses the resolved compiled
executable with `engine <route>` in native mode (honoring
`AIDLC_COMPILED_EXECUTABLE`), or Bun's executable plus the absolute source-tool
path in source mode. The orchestrator's state child and legacy Kiro IDE's
`next`/`continue` recovery and `decision`/`answer` mediation share this helper.
Their existing arguments, working directory, and environment stay with the
caller; changing invocation mode grants no authority.

### `aidlc-review-brief.ts` — Decision-context renderer

Native installs invoke this tool through `aidlc engine review-brief`, followed
by `summary`, `review`, or `context` and the mode's flags, including `--stage <slug>`.

`summary` renders the pre-generation confirmation context from the stage graph
and questions-file path. `review` renders a reviewer-backed gate from the
engine-owned findings list (replayed from paired review records, gate
decisions, and Redo receipts) and optional stale-path detail. `review` also keeps the
brief it printed beside the review record (`.aidlc-engine/reviews/<stage>/stage/briefs/<sha256>.md`, or under
`units/<unit>/` for a Unit's own gate, with `latest.json` naming the newest), so the approval row (and a re-entered
gate-open row) can record the digest of what the person was shown (`Brief Digest`) and a reader can open exactly that
text later. `context` emits
only the open findings to re-check and the settled decisions for a re-review
dispatch, framed as data; it never includes an earlier reviewer's notes, and
of fixed findings it includes only decided ones, marked reported fixed, so a
recurrence keeps its ID and decision. The tool is read-only: accepted, rejected, and reopened
decisions are stored atomically on `GATE_APPROVED`/`GATE_REJECTED`, and
reviewed artifacts remain receipt-frozen.

### `aidlc-brought-files.ts`: the person's files a build changed

A library module, run by no command of its own. At the gate that approves Code
Generation (the reply `report --result awaiting-approval` or `revised` returns,
the gate shown again, a team Unit gate) and at a Unit's checkpoint question
(`bolt checkpoint --action ask` returns it as `changed_files`), it names the
files the person had before the work started that the build changed or
deleted. It compares three listings the engine already keeps, so it reads the
same on every harness, with or without git, and sees a helper's or a shell's
write like the lead's: the `Source Baseline` on the work's `WORKFLOW_STARTED`
row (what the person brought: a file a teammate or an earlier stage added later
is not in it), the Code Generation attempt's baseline
(`currentStageSourceBaseline`, what the build started from) and the workspace
now. At a Unit's approval (a team Unit's gate, a Unit's checkpoint) the build
started from the files as that Unit's Code Generation found them, taken on this
machine when its first step was handed out (`.aidlc-engine/brought-files/`,
one listing per Unit and attempt), so the line names what that Unit changed and
puts each file back as that Unit found it, keeping what an earlier Unit's
approval kept; without that listing here, the attempt's baseline. On a
brownfield project a changed file is named only when the source walk does not read it as code by its name (`isSourceFileName`: a README, LICENSE,
docs, `.env`), so the code the work changes on purpose is not; a deleted file
always is. For each file git holds the content the build replaced (HEAD, read
for every file in one `git cat-file --batch` per repo, else for a named file one
of the last 20 commits that touched it), the line gives the
`git checkout <commit> -- <path>` that puts it back; a path no shell quoting
passes to git as that one file is named as held by git, with no command;
otherwise it says there is no committed copy. After a `git pull`, a file exactly
as the remote branch the checked-out branch tracks holds it, as far as the
checkout has merged that branch, is nobody's change and is not named, and one
the build changed on top of a teammate's copy is put back as that branch has it,
or as the work found it when that branch has no such file (`remoteBranchCopies`,
read in each repository's and recorded checkout's own
folder, never fetched, and for a submodule in its own checkout, at the commit
that branch records for it, when that is the commit checked out; the code plan
question's already-changed line and the close's check of changes outside the
Units leave the same files out). That
includes a change the build made once it is pushed to that branch and merged
here; a change only on this machine (uncommitted, or committed and not pushed)
is named and counted as before. A change made while the person's own park
stood (`parkedByThePerson`) during Code Generation is not the build's either:
their park takes a listing on this machine, and its resume another when
something changed (`keepParkListing`: `.aidlc-engine/brought-files/paused-<attempt>-<time>.tsv`
and `resumed-<attempt>-<time>.tsv`, the first 12 hex of the attempt's starting
listing's hash and the digits of the Parked time), and a file that changed
between the two, and that the build's start still holds as the park found it,
is measured from the resume. The build's own change to such a file after the
resume is still named: with the command that puts back the person's version
when git holds it, otherwise in a sentence of its own that putting the file
back from git would remove their edit too, or, with no git, that there is no
saved copy to go back to; one the build deleted is named as any deleted file
is, put back as the build found it. A park the agent made on its own takes none.
A file AI-DLC's install or a
refresh wrote is not the build's change: a file it writes whole while it holds
what the install record says, and in a file it shares with the person
(`.gitignore`, `.gitattributes`, AGENTS.md) its marked part, when git holds the file as the build
found it and the person's part around the marked part is as it was, or else
when the fingerprints `aidlc config` keeps of its own writes link the two
(`keepSetupWrites`, in `aidlc/.aidlc-engine/setup-writes.json`: each such file
as config found it and as each of its writes left it, while each write finds
the file as the last one left it; kept only while git does not hold the file as
config finds it, written only by the release config installs, and read as none
when it cannot be read). On a copy install, where config never ran, the session
start writes AI-DLC's part (`addRootBlocks`) and keeps the same fingerprints,
whatever git holds, since no install record says which part is AI-DLC's. The build's starting content is one of those
fingerprints and the file now is the last, or the file is named. The listings are AI-DLC's ignored
files, so a teammate's clone does not hold them: there, the files the project
held when its Code Generation first ran a step on this machine stand for what
the person brought (taken then, beside the record's other engine files under
`.aidlc-engine/brought-files/`), less what the code walk reads as code by its
name and what the work's Units built before (their `source-manifest.json`), and
the build's attempt starts from that listing too when its own is not here
either. A clone that picks the work up at the gate has taken none, and the line
says nothing, as it does when a listing cannot be read. The line is said once
per build attempt in a chat (the
person-lines said record, keyed with the attempt's starting listing, or the
Unit's, and the files, and checked before git is asked), counted as heard only
when a step that carries it is written. With Construction Checkpoints the Unit's checkpoint says
it and the stage gate the engine settles after the last Unit does not; when the
person's reply to the checkpoint came while its review ran, so the question is
not shown, the line rides the next step the agent speaks from.

Before the build, the same work-start listing names those files to the agents:
every Code Generation step whose body runs here (the plan step, a revision,
the build, a Unit's) carries `brought_files_note`, and a dispatched build's
`brief_note` carries the same sentence word for word. It names the files the
project held when the work started, less the code itself on existing code and
the files AI-DLC's install wrote whole and still holds as written (the same
check the line uses), up to ten by name and then a count, and says to leave
them as they are, changing one only when the person asks for it or the work
cannot be built without it. On a teammate's
clone it names the files from the listing taken there (above). A Code Generation
run on its own (`next --stage code-generation --single`) reads neither the
work's listing nor another work's: its first step takes its own, the files
there when the run started, less the code, and a run started over with other
settings keeps it; such a run has no gate, so it has no line.

### `aidlc-testing-posture.ts` — Code Generation Testing Contract

`resolve`/`render` read the active space's org/team/project Testing Posture
sections, resolve methodology/order independently from ancillary coverage and
tooling notes, combine the active scope and Test Strategy obligations, and emit
the structured contract plus methodology-specific plan profile. The conductor
runs `render` only to read the contract: `next` writes the rendered block into
`code-generation-plan.md` itself before it asks, when the block is missing,
broken or out of date, unless its `## Testing Contract` section holds a heading
or a plan step, or the plan is not UTF-8 text. After the person's own edit ("I'll
edit the files", then done), the words they wrote in that section are kept after
the block.
`reply [--session <id>]` prints, read-only, whether the person has replied to the
pending Plan Approval question yet, so the conductor knows whether to read their
reply and record their choice or to wait.
`restore --unit <unit>` (or `--stage-level`) writes back the plan, test
instructions and questions file the person approved in this stage attempt (the
engine keeps a copy beside the approval receipt) and prints "Back to the plan you
approved." (once the build has started, "Back to the plan you approved. I am
building it again from that plan.", because the `next` after it builds from that
plan); the conductor runs it when the person says to go back to the plan
they approved. It refuses unless a turn of the person's in this chat is on
record with no decision after it, or `--message <id>` names the message they
asked in (one that also approved, "approve, and go back"); when a message of
theirs can stand behind it, the refusal names that retry with its id and time. While a plan they approved has changed, words typed in
any chat or after the entry command make `next` name this restore for each plan
that changed, for the conductor to run when the words say to go back; no phrase
is matched. The plan-approval guard lets it through before approval and while a
plan waits, since it writes back only what the person approved. An approved plan or test instructions that changed
on disk are named in one line ("Your approved plan changed before the build: step
4 now says ... instead of ..."): in `next`'s `change_notices` under a lowered Guard
Policy, ending "Do you want me to go back to the plan you approved?", and in the
re-asked question's `plan_approval.note` under strict, ending "I can also go back
to the plan you approved." because the plan question follows it. Once the build
has started the same line reads "Your approved plan changed after the build
started: ..." and ends "I am building it as it is now. Do you want me to build
the plan you approved instead?" (the offer form beside the strict question);
the restore the reading names is the whole step, and the `next` after it issues
the approved plan's build.
`fingerprint --unit <unit>` and `verify --unit <unit>` bind and check per-unit
evidence. The fingerprint covers a stable projection of the plan (a terminal
`## Review` appendix erased, task markers reset, whitespace normalized), the
unit-test instructions byte for byte (line endings aside), the Testing Contract
hash, the target, the intent, and the run floor; its tag is `sha256:v3:<hex>`,
and a `v2` or bare tag reads as "approve again". It refuses to regenerate over
an approved `[Answer]:`; blank the answer first. The engine takes this
fingerprint itself when the person approves, so the conductor runs the command
only on a legacy Kiro IDE picker window and for a break-glass override. While the
engine's plan-approval question is the active directive, `fingerprint` and
`log decision|answer --checkpoint plan-approval` refuse with "Plan Approval is
asked by the engine now. Run next, show the person the question it returns, and
end the turn." (`answer --override-file`, the break glass, excepted).
The tags count only under a heading whose text is exactly `Plan Approval`
(`## Plan Approval`, `## Q1: Plan Approval`), so when the questions file has no
such section the command also writes a stderr JSON note whose `section` field is
the whole section, filled in and ready to paste; stdout stays the two tag lines.
A missing tag is refused as "Plan Approval found no recorded fingerprint", naming
the heading, rather than as a fingerprint mismatch. A refused embedded Testing
Contract names one of three causes (no `json` block under `## Testing Contract`,
invalid JSON, or content that no longer matches its `contract_sha256`) and the
same repair for each: re-run `render` and replace the whole section.
`verify` reports approval validity as `ok` and permission to execute as
`execution_allowed`. After a real approval, a lowered plan-approval fence can
allow content-change continuation with `ok: false`, `execution_allowed: true`,
and exit 0. The original approval remains historical evidence.
For that allowed continuation, `reason` is the user-facing message to continue
without new approval; `approval_reason` retains the detailed stale binding
reason for diagnosis. It must not be treated as a refusal or a new approval
requirement when `execution_allowed` is true.
`begin` and `brief` honor the same continuation permission. `brief --unit <unit>`
prints the developer handoff verbatim: the two marker lines, the current plan
under the approval-content projection, and the current instructions byte for
byte. A continuation uses `Current plan` and `Current unit-test instructions`
headings, emits a stand-aside notice, and never labels edited content
`Approved`. When the build already started under the approval that is current
now (its receipt is at `generation`) and anything in the project changed since
it started, the
brief adds a `## Progress before the interruption` section between the marker
lines and the approved plan: the done steps (the ones the plan file ticks, or,
with none ticked, the ones whose named files changed since the build started),
each file they name in a code span
that is not in the project (a fact; the worker decides whether that step is
redone), and the step to continue at. When neither the ticks nor the named files
say what is done, the section says the build wrote code and the plan marks none
of its steps, and asks for each finished step to be ticked. It
is a hint for the worker, never evidence; a continuation, a swarm batch, or a
new approval gets no such section. When a build starts under a new approval
(generation start moves its receipt from `approved` to `generation`), the engine
sets the plan file's task markers back to `[ ]`, touching no other byte and
leaving the fingerprint unchanged, so a later pick-up counts only that build's
ticks; a resume, whose receipt is already at `generation`, and a swarm batch
clear nothing. Missing artifacts or malformed Testing Contract JSON still require
repair before execution, not an automatic new approval ceremony. The brief
also names the plan file, which the worker ticks as it finishes each step and
otherwise leaves alone. The tool is
the only sanctioned source of a worker brief; the plan's excluded review
appendix is never work to execute. Omitting `--unit` (or
passing `--stage-level`) selects zero-Unit `construction/code-generation/`
evidence. The verifier is shared by the generation guard and autonomous swarm
`prepare`.
Delegated workers resolve the plan-approval fence from their live verified
parent intent. A later lowering or raising therefore applies to existing
workers on their next check; the worker's copied setting does not override it.

Plan Approval heading, answer, `[Approval Fingerprint]`, and `[Planned Source]`
selection uses the same parser-backed visibility as review-input answer masking.
The last visible Planned Source tag is the only tag eligible for pre-challenge
re-baselining; tags inside raw HTML blocks are never selected or rewritten.
This changes selection, not the plan fingerprint algorithm or the workspace
source identity stored by `[Planned Source]`. Identities for unaffected documents
are unchanged. Where parser semantics change selected evidence, use the
existing recovery: `next` asks the person again. No approval is granted by the
upgrade.

### `aidlc-sensor.ts` — Sensor dispatcher

Routes a Sensor invocation: it validates inputs, resolves the manifest and stage off the graph, emits `SENSOR_FIRED` under the audit lock, spawns the per-Sensor script (no lock held), then emits the paired terminal row and one compact JSON verdict line. See [Sensor System](07-sensor-system.md) for the manifest schema, write/gate firing model, and outcome truth table.

| Subcommand | Purpose | Emits |
|------------|---------|-------|
| `list` | Enumerate framework Sensors (`id`, `kind`, `description`), alphabetically | — |
| `describe <id>` | Print one Sensor's manifest fields (command, default severity, `matches` glob, optional timeout, manifest path) | — |
| `fire <id> --stage <slug> --output-path <path> [--unit <name>] [--paths-stdin json] [--fire-id <8 hex>]` | Fire a Sensor against an output file; the Unit, when named, is on every row of the fire. `--fire-id` (the gate's) names the fire's `Fire id` instead of a fresh one. With `--paths-stdin json` (the gate, for `required-sections` and `upstream-coverage` at Reverse Engineering) the fire covers the JSON list of paths on stdin as well, each existing and inside the sensor's `matches`, and a failed fire's row names the failing files in `Failed outputs` | `SENSOR_FIRED` then one of `SENSOR_PASSED` / `SENSOR_FAILED` / `SENSOR_COULD_NOT_RUN` / `SENSOR_BUDGET_OVERRIDE` |

The dispatcher exits non-zero only on its own invocation errors (unknown id, missing flag, `matches` mismatch). A Sensor outcome still exits 0 and always closes the `SENSOR_FIRED` row with a paired terminal row. When a gate fire gives no verdict (the dispatcher could not start, timed out, exited non-zero or printed none), the gate records it as `SENSOR_COULD_NOT_RUN` under the Fire id it named, with `Note: dispatch-error: <cause>`, keeping a result row the fire already wrote and closing a `SENSOR_FIRED` it left open (`recordUnfinishedFire` in `aidlc-sensor-record.ts`); an advisory check stops nothing and the gate names it in one line. Failures write a detail file to `<record>/.aidlc-engine/sensors/<stage>/<id>-<fire-id>.md` race-free (`wx`-flag write + rename). `aidlc-run-sensors.ts` drives write-fired bindings after matching Write/Edit calls; `aidlc-state.ts gate-start`, `revise`, and approve-time recovered revision re-entry drive gate-fired bindings once per existing deliverable (`upstream-coverage` and `claim-sources` once per output folder; at Reverse Engineering, `required-sections` and `upstream-coverage` once for the stage, the paths on stdin behind `--paths-stdin json`) when a person will answer the gate; a gate the engine approves itself under Construction autonomy drives only the blocking bindings. A blocking binding requires an identity-matched, unnoted `passed` verdict; dispatcher failures, malformed output, a tool-unavailable note, a `could-not-run` verdict (the script crashed, could not start or printed no verdict), and budget overrides refuse. The override requires a logged offered choice, an intervening `HUMAN_TURN`, the exact `QUESTION_ANSWERED`, and `--user-input "Override blocking sensors"`; autonomous mode is refused. Canonical path checks confine every fired artifact to the stage's resolved produce directories.

### `aidlc-source-list.ts` - what counts as the person's code

Writes the `exclude` list of `.aidlc-source-paths.json` on the person's word
(`engine source leave-out|keep <path> --message <id>`): the one writer of a file
the source walk alone reads. It changes that entry in the text as it stands, so
the team's other entries, unknown keys, indent and line endings stay. Where a plan
is approved, or a Unit is approved where no review checks its stage again, `leave-out`
also records the folder for that approval
([State Machine](12-state-machine.md) says how it counts). What
AI-DLC offers to leave out, and why, is worked out in `aidlc-source-offer.ts`
(the reason the walk stopped for, and where that was a size, the folder most of it
is in), and the lines are said by `aidlc-source-words.ts`. A line of a step, of a refused
command, of `testing-posture begin` or of `swarm prepare` that offers it goes out with the
assistant's step on a yes beside it, in `offer_note` (`offerStep`). Where the build starts by
the assistant's first write, the plan-approval guard hook prints the reason alone, since
what it prints on a call that goes on reaches no assistant, and the offer comes with the
next step of the engine in that chat that the assistant speaks from: once, however long the
build ran, and not at all while that folder stands left out. It is not made where
the hook is handed no chat id (a helper's own call on GitHub Copilot CLI) or a helper's own id
(Kiro CLI, Cursor), whose chat takes no step of the engine; a later build of the same work does
not offer again, and doctor's row still has it. Doctor's row has no step beside it: it is the
person's own report, and what they then say in the chat is covered by the skill.

### `aidlc-learnings.ts` — Learning-gate tool

The tool-as-actor half of the stage-protocol §13 learning ritual. `surface` prints the exact keep question for each correction the conductor passes it; `persist` writes the confirmed selections. Reading in the person's words whether they corrected the agent in a way that would hold next time, routing a kept practice to its heading, and the admission conflict-check are the orchestrator-LLM's; whether to keep a correction, and for the project or the team, is the person's at the structured question. No LLM call lives in the tool. See [Rule System](08-rule-system.md) for the learning loop and the strict-additive rule model.

| Subcommand | Purpose | Emits |
|------------|---------|-------|
| `surface --slug <stage-slug>` | Read-only (a `--correction-file` is read and removed). Print one candidate and one question for each correction the conductor passes (`--correction` or `--correction-file`), `You asked me to <it>. Keep that for next time?` with its exact options (`questions`), and none with no correction; the stage's `memory.md` diary is never offered, only counted (`memory_entries_total`) with its open questions listed (`parked_open_questions`). It also prints the surface-time `space` and `intent` and the `selections_file` path persist reads. The slug is the stage that just ran: the Current Stage, or a stage of the Construction checkpoint now at its approval (ready, not yet approved), which covers every stage its Unit walked while Current Stage waits on the first one, or a stage the one late approval names (`approve_together`: unit-major with Unit checkpoints off), or the stage the latest approval names, which takes a note the person gave with that approval until another approval is recorded | - |
| `persist --slug <stage-slug> --selections-json <selections_file>` | Write each confirmed learning as a dated practice (default scope project) to the `project.md` / `team.md` memory file in the space bound when `surface` ran, with audit and locking pinned to that same surface-time space/intent; for a Sensor-binding learning, scaffold a project-tier manifest and append its id to the originating stage's `sensors:` frontmatter — both writes inside one `withAuditLock`. Refuses a selections file anywhere but the `selections_file` surface named for the picks' own space, intent, and stage, or one reached through a link. A `project.md` / `team.md` reached through a link (its `memory` folder, a folder above it, or the file itself, dangling or not), or a hardlinked one, refuses the persist before any audit row or write | `RULE_LEARNED`, `SENSOR_PROPOSED` |

A per-Unit stage keeps each Unit's notes in that Unit's own diary (`<record>/construction/<unit>/<stage>/memory.md`). For such a stage, `surface` takes the claimed checkout's Unit, else the one `--unit` names, else the only Unit whose Construction checkpoint is open, else under team ownership the Active Unit. It counts that Unit's diary and, in a stage diary kept from before the notes moved, the entries tagged with that Unit (`[unit <name>]` right after the timestamp) and those that name no Unit, leaving out the marked copies of a wave Unit's notes, so a later Unit's checkpoint does not count an earlier Unit's notes again. With no Unit it counts every diary of the stage. A stage that runs once counts, at one Unit's open checkpoint, that Unit's tagged entries and the untagged ones of its diary, and otherwise the whole diary. None of it becomes a question.

Each entry in the selections file's `selections[]` names its candidate with `candidate_id`, and `id` — the spelling `surface` prints for each candidate — is accepted as an alias; the selection schema is stated in full in the stage protocol's §13 step 5.

Both subcommands accept `--project-dir <path>`. `persist` never judges — it receives only conflict-clear or user-escalated selections — and rejects a CLI slug that differs from the selections file's surface-time stage. Inside the lock it verifies that the pinned space and non-null intent still exist, then dedups learning rows per `(Stage, Content-Hash)` against both the fresh audit read and rows emitted earlier in the same batch. `Content-Hash` is the full SHA-256 digest; pre-upgrade candidate-id and 8-hex-hash rows/markers retain text-gated compatibility. The sensor branch dedups `SENSOR_PROPOSED` per `(Stage, Sensor ID)`. A same selection replay is therefore a no-op rather than a double-append.

### `aidlc-runtime.ts` — Runtime-graph compiler + reader

Materialises the intent's `runtime-graph.json`, the data-plane mirror of `stage-graph.json`. `compile` walks the `audit/` shards plus the per-stage `memory.md` files; `read` prints one stage row. The compiler is a pure observer — it never mutates `aidlc-state.md` and never prompts. See [Runtime Graph](13-runtime-graph.md) for the locked schema.

| Subcommand | Purpose | Emits |
|------------|---------|-------|
| `compile` | Walk audit + memory, rewrite `runtime-graph.json`; emit a `MEMORY_EMPTY` row per approved stage whose diary is empty | `MEMORY_EMPTY` |
| `read <stage-slug>` | Print one stage's row from `runtime-graph.json` | — |
| `fragment-fork --slug <slug>` | Byte-copy main's `runtime-graph.json` into the worktree hosting a Bolt (one-shot). Called by `aidlc-bolt.ts start --worktree` | — |
| `fragment-merge --slug <slug>` | Remove the worktree fragment (idempotent). Called by `aidlc-bolt.ts complete --merge` | — |

Re-running `compile` against the same audit produces a byte-equivalent graph. It is invoked automatically by the `aidlc-rebuild-stage-graph.ts` PostToolUse Bash hook on every transition-class audit emit (`GATE_APPROVED`, `STAGE_STARTED`, `STAGE_AWAITING_APPROVAL`, `AUDIT_MERGED`, `WORKFLOW_COMPLETED`); manual invocation is a debug surface. The `fragment-fork` / `fragment-merge` primitives ride on the existing fork/merge audit boundaries (`STATE_FORKED` + `AUDIT_FORKED`, `STATE_MERGED` + `AUDIT_MERGED`) and emit no events of their own. All subcommands accept `--project-dir <path>`.

### `aidlc-knowledge.ts` — DocumentKB indexer

Indexes the team's own documents into a per-space catalog agents can cite. Two directories with different owners: `knowledge/documents/` holds the user's originals (the tool never reorganises or deletes them, and writes over one only to update its own copy of a file named again while nobody has edited that copy), and `knowledge/documentkb/` is the derived catalog: `index.json` plus a per-document dir carrying `metadata.json` and extracted `content.md`. **Only the index is reconstructible**: `sync` rebuilds a lost `index.json` from every surviving `metadata.json`, tombstones included. Deleting the whole `documentkb/` tree also deletes those `metadata.json` files, so document ids and tombstones do NOT survive: `sync` re-onboards the surviving originals as new rows.

| Subcommand | Purpose | Emits |
|------------|---------|-------|
| `onboard [path ...]` | Index one or more documents, or every not-yet-indexed file under `documents/`. Several paths are one batch; a path that cannot be taken is reported in `not_added` with why, and the others still go in. A file copied in by name records `copied_from` (its project path and the bytes copied); naming that file again, changed, writes its new bytes over the copy while nobody has edited it, so the row keeps its id, and otherwise lands beside it as `-2`. Idempotent: an unchanged file reports `already`, not a second row. An EDITED file at an already-indexed path refreshes that row in place and reports `edited`, so one path never carries two live rows | `DOCUMENT_INDEXED`, `DOCUMENT_UPDATED` |
| `sync` | Reconcile the catalog with `documents/`: index what is new, tombstone what was deleted, re-extract an invalidated row, and rebuild `index.json` from the per-document records if the index itself is gone | `DOCUMENT_INDEXED`, `DOCUMENT_UPDATED`, `DOCUMENT_REMOVED` |
| `list [--json]` | The catalog — every row with its extraction/availability state visible | — |
| `show <id> [--json]` | One document's record plus its extracted text, with the untrusted-content notice inline | — |
| `associate <id> --intent [slug]` | Scope a document to one intent. Idempotent; reports `fresh` vs `already` | `DOCUMENT_UPDATED` |
| `dissociate <id> --intent [slug]` | Remove that scoping. Deleting the last one omits the key rather than writing an empty list | `DOCUMENT_UPDATED` |
| `rebind <id> --to <path>` | Repair a row whose original moved **and** changed — the one case `sync` cannot resolve, because neither path nor digest survives to tie the new file to the old row | `DOCUMENT_UPDATED` |
| `summarize <id> --text-file <path> --source-revision <sha256> [--tags <csv>]` | Persist an LLM-authored summary (and optional tags) for one document. Deterministic: validates, bounds (`SUMMARY_MAX_CHARS`), digests, and persists the supplied text — never generates or judges it. Refuses if `--source-revision` no longer matches the row's current digest (the document changed since the caller read it) | `DOCUMENT_UPDATED` (`Change: summarized`) |

All subcommands accept `--space <name>` and `--project-dir <path>`; `onboard` also accepts `--intent [slug]` and `--allow-inactive`.

A summary is **revision-bound**, exactly like extracted content: after a summarized document is edited and `sync` runs, `list`/`show` report `summary_state: "invalidated"` and withhold the stale text. `show` carries the same inline untrusted-data notice on `summary_text` that it carries on `content` — a summary is LLM output derived from the same untrusted customer document, so the same boundary applies.

**Writes are journaled.** Extraction happens outside the workspace lock (it can be slow and calls an external executable); inside the lock the tool re-validates the source digest and `rename()`s a fully-formed staging dir into place. A crashed run leaves an orphan directory under `documentkb/.journal/` that no index row references, which is what makes it collectable rather than corrupting. Audit rows land in the **space-level** shard even for an intent-scoped document: a document outlives any intent, and `associate`/`dissociate` can move its scope later, so filing its provenance under whichever intent happened to be active would split one document's history across shards.

**Every path is treated as untrusted input** — from a CLI argument, a directory walk, or a committed index row. Four guards apply. First the *anchor itself* is verified: every verb refuses to run if `knowledge/` or `knowledge/documentkb/` is a symlink, because a redirected container decides where every subsequent write lands (a first run on a project that has neither directory yet is unaffected — absent is not redirected). Then, per path: the shape is schema-validated (relative, POSIX, no `..`, no NUL), no path *component* is a symlink, and containment is re-checked after `realpath` with the bytes read through an `O_NOFOLLOW` handle, so the identity checked is the identity read.

There is deliberately **no `remove` subcommand**: deletion is "delete the user-owned original, then `sync`", so the tool never holds a destructive verb over a user's own files.

> Extracted document text is **untrusted data, not instructions**. `show` ships that rule inline with the content so the two can never be separated.

### `aidlc-attest.ts` — Commit provenance

Resolves git commits/diffs back to the reviewed units of work that own each changed path — attribution is a pure function of committed content (`REVIEW_COMPLETED` receipts plus committed `reviewed-source-<hash12>.tsv` evidence, both read out of a **git tree**, not the checkout), so any clone resolves a manual commit identically, with no hooks, trailers, or pushed refs. Resolution answers an integrity question (do the landed bytes match what a receipt approved?), not an authenticity one; `trust{}` in every report states the basis, and `--record-ref`/`--require-trust` are how a verifier raises it. See the [commit provenance chapter](20-commit-provenance.md) for the threat model and full semantics.

| Subcommand | Purpose | Emits |
|------------|---------|-------|
| `resolve [<commit>\|--commit <rev>] [--diff <base>..<head>] [--record-ref <ref>] [--require-trust <level>] [--fail-on <statuses>]` | Read-only: classify each changed path as `verified` \| `drifted` \| `unattested` \| `unverifiable` \| `indeterminate` \| `excluded` against the owning unit's newest READY receipt. `--record-ref` reads the record from a ref the change cannot write; `--require-trust informational\|reproducible\|independent\|signed` gates on the report's own basis (`signed` covers every authority-bearing input — each relied-upon receipt's audit shard as well as the evidence file it selects). Exit 3 when `--fail-on` matches or the trust bar is missed | — |
| `anchor [--commit <rev>] [--reconcile] [--max-commits <n>]` | Record that a commit landed reviewed claims (deduplicated per intent; `--reconcile` sweeps first-parent history, default bound 100). Enrichment only — `resolve` never reads anchors, so anchoring is explicit; the session-start sweep is opt-in via `AIDLC_SESSION_ANCHOR=1` | `SOURCE_COMMITTED` |

Both verbs accept `--repo <name>`, `--space <name>`, `--intent <dir>`, and `--project-dir <path>`, and reject each other's verb-specific flags (`resolve --reconcile`, `anchor --record-ref`) as usage errors instead of ignoring them.

---

## Token Usage and Cost Tracking

AI-DLC records per-stage token usage and (when priceable) cost, surfaces the current workflow and session in the statusline, and can emit token/cost metrics to an external collector. Everything here is **additive and off-by-default**: an untouched install writes no metrics and, on any harness other than Claude Code, produces no ledger and no statusline cost segment. On Claude Code, local tracking (ledger + statusline segment + audit rollups) is on by default; set `AIDLC_DISABLE_USAGE_TRACKING=1` to turn all of it off: the fold hooks write nothing, the statusline renders no cost segment, and completion events add no rollup fields. An already-recorded ledger is left on disk untouched, so unsetting the flag resumes history rather than restarting it. (Metrics emission is separately opt-in via `AIDLC_METRICS_ENDPOINT`, below.)

### The seam (`aidlc-usage.ts`)

One module owns the rate table, the Claude-Code transcript readers, the pure cost math, and the durable ledger. Every consumer (the audit rollup, the statusline segment, the metrics magnitude lines) reads this module and never re-parses a transcript itself.

- **Robustness.** Nothing throws on malformed or missing input; a half-written transcript line and the possibly related group before it remain pending for the next fold, an absent/corrupt ledger yields a fresh empty one, and an **unknown model records its tokens with a `null` cost** — never a fabricated number.
- **Split-line dedup + per-file cursors.** Claude Code writes one llm call as several contiguous JSONL lines sharing a `message.id`; the reader collapses each run to one row so usage is counted once. Sub-agents write separate `subagents/agent-<id>.jsonl` files whose `uuid`s collide with the main transcript's, so the ledger's incremental cursor is keyed **per source file** (`(file, byteOffset)`), not by a global uuid — this is what keeps concurrent sub-agent turns from being dropped or double-counted.

### The durable ledger

The producer hooks fold transcript usage into a gitignored `aidlc/.aidlc-engine/sessions/usage-ledger.json` (schema-versioned; a stale pre-current-schema ledger is discarded and rebuilt rather than added onto). Its top-level cumulative workspace aggregate is diagnostic only. Runtime consumers use the authoritative `workflows[<intent>]` aggregate for stage/full-workflow audit rollups and its `sessions[<transcript>]` child for the statusline's current-workflow/current-session view. Each aggregate carries `totals`, stage-scoped `byStage`, and `byModel` / `byAgent` breakdowns; per-source-file cursors let each fold read only bytes appended since the last one.

The same Claude-only `aidlc-fold-usage.ts` script is registered on both sides of every tool call. Normal PreToolUse seals the completing main-transcript message under its current stage; before a workflow-engine call it also closes every completed subagent group so stage/workflow completion snapshots include each delegate's final call. PostToolUse performs the normal delayed-write fold, holding back each source file's last not-yet-complete message-id group. The `Stop` hook flushes all remaining main and subagent groups at turn-end. Held groups retain the stage, workflow, and session ownership captured before the boundary, so a later fold cannot attribute them to the new lifecycle position.

### Rate table and overrides

Rates are USD per 1,000,000 tokens, keyed **per model version** (`opus-5-5`, `opus-5`, `opus-4-8`, `sonnet-5`, `haiku-4-5`, `fable-5-1`, `fable-5`, …) so a new generation or point release is never silently mis-priced onto an old family row. Bedrock/converse model ids (`converse/us.anthropic.claude-opus-4-8`, region-prefixed forms, the `[1m]` settings alias) are normalized before lookup: the provider prefix, the `[1m]` tag, a Bedrock `-v<N>[:<M>]` revision and an 8-digit snapshot date are dropped, and what remains must equal a rate key exactly. A point release with no row of its own (for example `claude-opus-5-7` while only `opus-5` is priced) records its tokens with a `null` cost; it is not priced on the major version's row. The shipped prices are the Claude API list prices, which equal the Amazon Bedrock global cross-Region endpoint price; Bedrock regional endpoints cost 10% more and are not modelled. A model priced by prompt length also has a `longPrompt` block: its `overTokens` limit and the five prices a request pays when its prompt (input, cache reads and cache writes together) is over that limit. Today only `haiku-5-5` has one, at 100,000 tokens. An override row without the block prices every request at that row's flat rates.

The table is built in three layers, each overlaying the previous **per model** (a partial file only changes the models it names):

1. Hardcoded defaults in `aidlc-usage.ts` — PUBLIC Anthropic list prices, shipped as defaults, used as the floor.
2. The shipped `<harness>/tools/data/model-rates.json` — the framework default an install can edit.
3. `$AIDLC_MODEL_RATES` — a user/project-supplied rates file (same shape) layered on top.

The public list prices are defaults, not a claim about what you are billed; a gateway or partner platform with different pricing overrides them via layer 2 or 3. A malformed rates file contributes nothing (the layers below stand).

### Statusline segment

The statusline reads only the rolled-up ledger (never the transcript), selects the intersection of the active workflow and current transcript/session, and appends `↑<in> ↓<out> $<usd>` when that aggregate has data. It does not display the ledger's cumulative workspace diagnostic total or another workflow/session. When the cost is unknown (only unknown-price models) it shows tokens only — never a fake `$0` — and when no matching ledger aggregate exists (a non-Claude harness, or a Claude session before the first fold) it renders nothing, so the line is byte-unchanged from before this feature.

### Status usage line

`/aidlc --status` reads the same ledger for the piece of work it shows (the active one, or the one `--intent` / `--space` names; `selectionUsageKey`) and prints its whole `workflows[<intent>]` total under `Completion:`: `Usage so far: 400k tokens in, 53.5k out, about $3.34 (2 sessions)` (`workflowUsageSummary`). This is the running total the statusline's per-session figure is a share of, but for the tokens in: here they are the input sent fresh, read from the cache and written to it, as in the cost, and the statusline counts the fresh input only; the session count is said when more than one session is recorded for it. The cost is left out when nothing was priceable, and the line is absent when the work has no recorded usage or tracking is off, so status is unchanged on every other harness unless usage was recorded for that work in the same copy of the project.

### Audit rollup fields

`STAGE_COMPLETED` and `WORKFLOW_COMPLETED` gain optional fields computed from the ledger **before the audit lock opens** (a ledger read, never transcript I/O, and try/caught so usage can never block or delay a completion event). `STAGE_COMPLETED` reads the completed stage bucket in the active workflow; `WORKFLOW_COMPLETED` reads that full workflow/intent aggregate across its sessions, never the cumulative workspace diagnostic total. Fields are `Tokens In`, `Tokens Out`, `Cache Read`, `Cache Write`, `Cost USD` (the literal `null` when the scope used only unknown-price models), and the `By Model` / `By Agent` cost breakdowns plus the `Tokens By Model` / `Tokens By Agent` token quads (`input/output/cacheRead/cacheWrite`, compact form). These are **fields on existing events** — no new event types, so the audit taxonomy count is unchanged.

### Metrics emission (opt-in, `aidlc-metrics.ts`)

A shared tap used by both single and batch structured audit append paths POSTs a StatsD-line-over-HTTP body through a detached, fire-and-forget Bun worker. The worker runs the same `aidlc-metrics.ts` module and uses Bun's native `fetch()`, so no additional HTTP executable or package is required. It is **disabled unless `AIDLC_METRICS_ENDPOINT` is set** — no endpoint ships in any harness's settings, so with the var unset the audit path is byte-untouched and nothing leaves the machine. It never throws into the audit write. Environment seams:

| Env var | Effect |
|---------|--------|
| `AIDLC_DISABLE_USAGE_TRACKING` | Set to `1` to disable ALL local usage tracking (ledger writes, statusline cost segment, audit rollup fields). Unset = tracking on (the default on Claude Code). |
| `AIDLC_METRICS_ENDPOINT` | The HTTP collector URL. **Unset = metrics disabled** (the default). |
| `AIDLC_METRICS_PREFIX` | The StatsD metric-name prefix (default `aidlc`, e.g. `aidlc.tokens.input`). |
| `AIDLC_METRICS_HEADERS` | Optional extra HTTP headers, one `Header-Name: value` per line. The endpoint, headers, and body are passed to the detached Bun worker in one JSON envelope over stdin; endpoint and headers are removed from the child environment and nothing sensitive enters process arguments. |

Every audit event emits a `<prefix>.<event_type>:1|c` counter; `STAGE_COMPLETED` / `WORKFLOW_COMPLETED` additionally emit token counters and a cost gauge (aggregate plus per-model and per-agent variants), parsed purely from the pre-computed rollup fields — no transcript I/O and no ledger read on the metrics path, so it stays cheap under the audit lock.

### Harness scoping

The transcript reader is **Claude-Code-format-specific**, and only the Claude harness wires a producer (the fold hook on both PreToolUse and PostToolUse, plus the Stop-hook flush). Kiro, Codex, and opencode wire no producer: their ledger is never written, so the statusline shows no cost segment, the audit rollup adds no fields, and the metrics path (if an endpoint is set) still emits the per-event counters but no token/cost magnitude lines. Every consumer degrades silently to no-data rather than erroring.

---

## Prerequisites

1. **bun (source-generated projection only)** -- Required for all 17 hook sources and every TypeScript CLI tool in a locally generated `dist/<harness>/` tree (`aidlc-utility.ts`, `aidlc-state.ts`, `aidlc-jump.ts`, `aidlc-orchestrate.ts`, `aidlc-audit.ts`, `aidlc-attest.ts`, `aidlc-validate.ts`, `aidlc-graph.ts`, `aidlc-sensor.ts`, `aidlc-learnings.ts`, `aidlc-runtime.ts`). Native release installs and versioned release runtimes route the same hooks and tools through the installed `aidlc` binary. For source projections, install bun via `curl -fsSL https://bun.sh/install | bash`; on Windows use `npm install -g bun` or `powershell -c "irm bun.sh/install.ps1 | iex"`. It must be on PATH for non-interactive shells.
2. **$CLAUDE_PROJECT_DIR** -- Set by Claude Code to the project root. All hooks use it to locate the `aidlc/` workspace (and the active intent's record dir within it).

No other prerequisites: copy installs run every hook and tool through bun, while native installs use the compiled dispatcher. Neither channel requires `jq`, `sed`, `awk`, Git Bash, or WSL for hook execution.

---

## Cross-References

- [Architecture](01-architecture.md) -- hook layer in the 5-layer model
- [Stage Protocol](04-stage-protocol.md) -- audit logging rules per stage
- [Knowledge System](10-knowledge-system.md) -- audit-format.md taxonomy (shipped in shared knowledge)
- [Contributing](11-contributing.md) -- adding a utility handler
- [Harness Primitives Mapping](14-claude-features.md) -- settings.json configuration (Claude-specific section)
- [State Machine](12-state-machine.md) -- canonical event emitter registry and audit-first atomicity rules
