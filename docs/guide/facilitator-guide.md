# Facilitator Guide

This page is for the person running an AI-DLC workshop or supporting a team
through its first workflows. It covers what to check before the day, how to
keep a run small, and what to do when a team gets stuck. Participants should
read [Onboarding](onboarding.md) instead.

---

## Before the workshop: the readiness pass mark

Asking a team to install AI-DLC and report any problems is not enough. A
machine whose hooks never run reports nothing, and on most harnesses
`aidlc doctor` on a fresh install passes before any hook has had a chance to
run. A machine is ready only when it has run one real workflow stage and the
doctor shows the hooks fired.

Run these steps on each participant machine, in the folder the team will work
in. Folder trust and hook settings are per folder, so a scratch folder proves
less.

1. **Set up the project.** In a terminal in the project folder, run
   `aidlc config --harness <name>` (for example `copilot`). It shows a
   `Setup check - N of M sections need you.` table and offers to walk you
   through what it flagged.
   - Pass: the `Runtime` row reads `[ok]` and `hook PATH ready`, and the
     `Trust` row reads `[ok]`. A `Runtime` row that reads
     `on this shell's PATH only` passes too when the tool is started from
     that terminal. On Copilot the `Trust` row reads `[needs]` when
     the Copilot CLI has not trusted the folder, and it cannot see VS Code's
     own switches, so check those by hand; see
     [GitHub Copilot on Windows](#github-copilot-on-windows).
   - `Models` or `Providers` showing `[needs]` does not stop the hooks. See
     the `Models` and `Providers` rows in
     [Troubleshooting](15-troubleshooting.md#native-install-channel) for what
     to answer.
   - On GitHub Copilot, Cursor, and Kiro IDE the `Models` row reads `[ok]`
     and names the host, for example `every agent uses your GitHub Copilot
     session's model and effort`. Agree with the team before the day which
     model and effort to pick there; teams without Opus should start at
     medium effort. See
     [Choosing a Model and Effort](18-install-and-lifecycle.md#choosing-a-model-and-effort).
2. **Check the install.** Run `aidlc doctor`.
   - Pass: the summary line reads `0 problems`.
   - Read every warning. A `Runtime hook PATH` warning means the host may
     start the hooks without finding `aidlc`: fix it first. On GitHub Copilot
     and Kiro IDE, `AIDLC hooks have not run in this project yet` is expected
     before the first chat in the folder; step 4 shows whether they run.
3. **Run one stage.** Open the harness in the same folder and start a
   throwaway workflow, for example:

   ```text
   /aidlc express Add a --version flag to the CLI
   ```

   (`$aidlc` on Codex CLI.) The initialization stages run on their own. When
   the first real stage asks you something (a question or an approval),
   answer it the way the harness shows it: pick an option where a picker
   appears (Claude Code, Codex CLI), or type the number or your answer in the
   chat where the options are numbered (GitHub Copilot and the others). On
   GitHub Copilot, if the agent says AI-DLC's hooks have not run in this
   project, fix the switches it names before the workshop.
4. **Check the hooks fired.** Back in the terminal, run
   `aidlc doctor --verbose`.
   - Pass: a row `Hooks last fired:` lists hook names with current times,
     for example `plan-approval-guard` and `continue-workflow`.
   - Fail: `Hooks have never executed although this workflow has progressed`,
     or a `Hook heartbeat data` row saying no hook has ever fired, means the
     host is not running AI-DLC's hooks on this machine. Fix it before the
     workshop.
   - Not ready: a `Hook failures, the latest within the last day` warning
     means a hook ran into a failure it could not report at the time; the row
     names the reasons.
   - Not ready (GitHub Copilot): a `Steps not passed to the agent` warning means steps AI-DLC worked out did
     not reach the agent; the row says how many times, when, what can cause it, and what to do.
   - Slow, not broken: a `Git start time` warning means this machine takes long to start git, so AI-DLC's steps
     take longer on it. Run doctor again when the machine is quiet; if it still warns, allow more time on this
     machine and show the row to whoever looks after it.
   - Not ready: a `Your replies are not being recorded: ...` warning means
     your answers are not reaching AI-DLC, so approvals will be refused later.
     Its fix line names the step for this tool.
5. **Put the test away.** In the chat, run `/aidlc intent archive <name>`
   with the name of the test work (`/aidlc intent` lists the names). Nothing
   is deleted. The next `/aidlc` asks which work to continue, or, when none
   is left, asks you to describe new work. On a machine whose hooks only
   partly work the chat may refuse this; then run
   `aidlc engine intent archive <name>` in your own terminal instead.

Ask each team for the output of steps 1, 2 and 4 from a participant machine a
week before the workshop. That costs them minutes and shows whether the
hooks, the PATH and the folder trust are wired.

The `workshop` scope (`/aidlc workshop`) is for the facilitated group session
itself. It is a 23-stage run, not a readiness check.

---

## Before the workshop: bring a vision note and a tech-environment note

Ask each team to bring two short notes to the first session. They turn the
first hour from answering questions into checking answers.

- **A vision note**: one paragraph on what they are building and for whom,
  the features in the first release, what is not in it, and the questions
  they already know are open. On the day it goes into the first request:
  `/aidlc workshop Read ./vision.md and build what it describes`
  (`$aidlc workshop ...` on Codex CLI). See [Writing a Vision Document](writing-inputs/vision-document-guide.md).
- **A tech-environment note**: language and version, framework, test tool,
  cloud and deployment model (or "local only"), prohibited libraries with the
  reason and what to use instead, the security basics, and one short example
  of a typical endpoint, function and test. Before the first run, save it as
  `aidlc/spaces/default/knowledge/aidlc-shared/technical-environment.md`, where
  every stage reads it. See
  [Writing a Technical Environment Document](writing-inputs/technical-environment-guide.md).

Each guide starts with a short version; for a workshop that is enough. Teams
working on an existing codebase add what this work must not change to the
vision note.

---

## Keep side tasks small: name the scope

A plain `/aidlc <description>` has the agent propose a plan from its words, or
offer to compose one, and `classic`, the default, runs 15 of 30 stages after setup. A bug
report in plain words is usually proposed `bugfix`; when the agent offers to
compose instead, the list beside the offer names `bugfix` first, and picking
the default runs a much larger workflow. Name the scope as the first word:

| The side task is... | Type | Stages |
|---|---|---|
| A known bug with a known fix | `/aidlc bugfix <what is broken>` | 6 / 30 |
| A small change or a quick end-to-end try | `/aidlc express <the change>` | 7 / 30 |

`feature` runs every stage (30 / 30). It suits a production feature, not a
side task. See [Workflow Profiles](workflow-profiles.md) for every scope.

Start a side task in its own project folder, so it does not mix with the
team's main workflow.

Tell participants this at kickoff: side tasks outside the planned use case
take `bugfix` or `express`, not the default.

---

## Fewer questions: depth

Depth sets how many questions each stage asks and how long its documents
are. At `Standard` depth a stage aims for about 5 to 8 questions; at
`Minimal` it aims for about 2 to 4. These are targets, not caps: a vague
answer or a contradiction still gets a follow-up.

- Mid-workflow, type `/aidlc --depth minimal`. It changes the depth of the
  running workflow.
- At the start, add it after the scope, for example
  `/aidlc classic --depth minimal <the work>`.

`bugfix`, `express`, `poc`, `refactor`, and `security-patch` already default
to `Minimal`. `classic`, `feature`, and `workshop` default to `Standard`. See
[Scopes and Depth](05-scopes-and-depth.md#the-3-depth-levels).

---

## Fewer stops: learnings and summary confirmation

`workshop` keeps two checks at every stage: the `Looks correct` summary
confirmation, and the "Keep that for next time?" learnings question after the
group corrects the agent. In a room that is often more stops than the group
needs. Turn both off when the
work starts:

```
/aidlc workshop --learnings off --summary-confirmation off <the work>
```

Questions and approval gates still run. Learnings off means nothing from the
run is saved to project or team memory; summary confirmation off means a
misread answer is caught at the approval gate instead of before the artifact is
written. Keep learnings on when teaching the learning loop is part of the
session. See
[Fewer stops](05-scopes-and-depth.md#fewer-stops-for-a-workshop-or-small-work).

---

## Construction: one Unit at a time

When Inception splits the work into several Units, Construction can run them
two ways:

- `unit-major`: one Unit goes through its design stages and Code Generation
  before the next Unit starts. Teams see working code sooner.
- `stage-major`: every Unit goes through one stage before any Unit moves to
  the next, so a team with six Units answers six sets of questions at each
  stage. When the scope builds a walking skeleton, that first Unit still goes
  all the way to code before the rest.

New solo workflows whose scope splits work into Units and writes code record
`Construction Iteration: unit-major` when they are created. Before
Construction starts, open the work's `aidlc-state.md` (under
`aidlc/spaces/<space>/intents/`) and check that line. If it says
`stage-major`, or the line is missing (which also means stage-major), switch
it during Inception. Ask the agent, or run this in the project folder:

```bash
aidlc engine state set-construction-iteration unit-major
```

If that is refused with `Select Construction Execution: serial`, the work is
set to build Units in parallel: run
`aidlc engine state set-construction-execution serial` first, then switch.

Once Construction has started, say it in the chat ("from here on, build one
unit at a time"): the agent switches it at once and says how to undo it, and
the Units already finished keep their work. See
[Construction order and execution](12-cli-commands.md#construction-order-and-execution).

When a participant opens the facilitator's solo work in their own clone while
the facilitator builds it, AI-DLC offers them an open Unit to take as their
own, the whole work to carry on, or to follow along. When they take one, the
facilitator's next step says so in one line ("<name> took checkout-ui; this
session carries on with the rest, one Unit at a time, and you can ask to sign
off each taken Unit's result yourself before it counts as done.") and
the work carries on as team work, with nothing asked again. See
[A second person on solo work](workshop-mode.md#a-second-person-on-solo-work-and-the-leads-sign-off).

---

## Recovery playbook

A team is stuck when the same refusal comes back after a retry, the agent
repeats a command and gets the same error, or every `aidlc` command the agent
runs is refused. Waiting does not clear a loop like that, and the agent
cannot think its way out.

### 1. Stop the loop

Stop the agent (the stop button in the chat, or Esc in a terminal harness).
Each retry costs minutes and credits.

### 2. Capture a diagnostic report from your own terminal

Open a terminal yourself (not through the agent), go to the project folder,
and run:

```bash
aidlc doctor --export
```

AI-DLC's checks act on what the agent does. A command you type in your own
terminal is not the agent's action, so this works even when every command the
agent tries is refused. The doctor writes a redacted report under
`aidlc/diagnostics/` and prints its path. It holds no source code and no
document bodies. Attach it when you report the problem. See
[Sharing a Diagnostic Report](15-troubleshooting.md#sharing-a-diagnostic-report).

### 3. Read the fix lines

`aidlc doctor` prints a `fix:` line under every problem and warning. Follow
it before anything else.

### 4. Match the symptom

| What the team sees | What to do |
|---|---|
| The workflow waits and does not move on | If it shows a question or an approval gate, it is waiting for you: answer what it shows, one of the options it lists, or **Approve** / **Request Changes** at a gate. If it shows neither and the agent says work is still running in the background, let that finish. `/aidlc --status` shows where it is. To leave a stage, jump with `/aidlc --stage <slug>`. |
| Answers or approvals are not recorded, or the doctor says hooks have never executed | The host is not running AI-DLC's hooks. Fix what the doctor names (PATH, folder trust, hook approval, the chosen agent), restart the harness, and run the readiness pass mark again. |
| The agent's `aidlc` commands are refused during Code Generation, and they start with `cd <path>;` | Ask the agent to run each `aidlc` command on its own, with nothing before it. The check reads a `cd` in front of a command when it names an existing folder by its full path, and judges the command as run in that folder (on Windows, Git Bash's `cd /c/path` counts as a full path); it refuses a `cd` it cannot read, such as a relative path, a variable, or an unquoted Windows path such as `cd C:\path` (read only in a PowerShell line joined with `;`). `aidlc --status`, `aidlc doctor`, and `aidlc engine orchestrate next` on their own are allowed. Older builds refuse every `cd` that leaves the current folder, and some also refuse plain `aidlc --status` and `aidlc doctor` in this state; go to the next row. |
| Code Generation work is refused with `AI-DLC is not on the build step` or `the Code Generation step went out of date` (while Units are built in parallel: `a change goes through only inside one Unit's own prepared worktree`) even after the plan was approved | First let the agent run the command the refusal names, exactly as written and on its own. The refusal spells it the way this install runs it: `aidlc engine orchestrate next` in a native install, `bun <harness-dir>/tools/aidlc-orchestrate.ts next` in a copied one. When the refusal says the plan is already approved, nobody needs to approve it again. If the same refusal comes back, use the last resort below. `/aidlc --plan-approval off` and Guard Policy `off` do not release this refusal, with three exceptions. Under Guard Policy `off` a build step the chat compaction set aside goes on by itself when its plan was approved, so this refusal does not appear there; nor does it at the open Code Generation gate under Guard Policy `relaxed` or `off`, where the work goes on from the approved plan. While Units build in parallel a lowered fence lets the write through with the stand-aside line, and with the fence on a Unit's code belongs in its prepared worktree under `.aidlc/worktrees/`, where it passes. |
| The conversation is long or confused | Open a new chat and type `/aidlc --resume`. The workflow continues from the files on disk, not from the old conversation. |

### Last resort: switch the Plan Approval check off

`AIDLC_DISABLE_PLAN_APPROVAL_GUARD` turns off the check that refuses work
during Code Generation. Use it only while a person is watching the session,
and only to get past a refusal that is wrong.

The quickest way needs no restart. Say it in the chat ("turn the plan approval
check off for this project"): the agent runs the command below, and the check
lets it through because you just asked. Or run it yourself in a terminal in the
project folder:

```bash
aidlc config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --local --yes
```

It works while the workflow is running, and the check is off from the agent's
next action, for every workflow in this project on this machine. AI-DLC then
says in the chat what the check is for, that it is off and since when, and offers
to turn it back on, and repeats it at the start of every chat while it stays off
(except on opencode, which shows no session-start context). As soon as the
team is past the problem, answer that offer in your own words, or run the same
command with `--clear-bypass` in place of `--bypass`.

Or set `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1` in the environment the harness
starts with, for every workflow in a harness started with it. The hooks read
it from that environment, so set it before you start the harness:

- Close every window of the harness first.
- On Windows PowerShell with VS Code:

  ```powershell
  $env:AIDLC_DISABLE_PLAN_APPROVAL_GUARD = "1"
  code C:\path\to\project
  ```

- On macOS or Linux: `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1 code /path/to/project`
  (or the harness's own command instead of `code`).

Start the harness again without the variable as soon as the team is past the
problem.

While the check is off either way, the workflow's audit trail records that it
was off (`GUARD_DISABLED`).

### When to pivot

Debugging AI-DLC is not what the team came for. If a team hits the same
failure twice after working through this playbook, stop: keep the diagnostic
report, and move the team to its fallback plan, for example a harness that
passed the readiness pass mark on their machines. Agree the fallback before
the workshop so the switch takes minutes.

---

## How strongly each harness enforces the workflow

AI-DLC runs the same engine everywhere, but each host gives its hooks
different powers. A weaker row means the workflow relies more on the agent
following its instructions, and a failure is easier to miss.

| Harness | How questions appear | Can AI-DLC refuse an agent's action? | At the end of a turn | Hooks run only when | Gaps to know |
|---|---|---|---|---|---|
| Claude Code | Native picker; picker answers count as your turn | Yes, every check | Keeps the workflow going until the step is reported | Claude Code was started in the folder after setup, and no `"disableAllHooks": true` setting or organization policy stops them (the doctor checks) | None noted |
| Codex CLI | Picker, with numbered prose as the fallback; picker answers count | Yes, every check | Keeps the workflow going | The project's hooks are trusted (one interactive trust pass, or the shipped trust seed) | AI-DLC's status line is the project's choice, for everyone in it (`$aidlc --statusline on`) |
| GitHub Copilot (CLI and VS Code) | Numbered prose; type your answer. Pickers are refused while a workflow runs, because their answers do not count | Yes, through Copilot's deny channel. Live-verified on the CLI; on VS Code documented but not yet verified live | Keeps the workflow going | In VS Code, the workspace is trusted and Chat: Use Hooks is on (an organization can switch it off). For the Copilot CLI, the folder is in `trustedFolders`. `aidlc` must be on the PATH the host starts with | No status line. The doctor warns until a Copilot chat has started in the folder, and when no hook has run for your message, the chat says so; a real stage and your reply are still the full readiness check |
| Cursor | Numbered prose | Yes | Cannot hold the turn; the reminder arrives as a follow-up message | The project is in a git repository and the folder is trusted (the doctor checks the repository) | Headless `agent -p` runs cannot pass approval gates. No status line |
| Kiro CLI | Numbered prose | Yes | Keeps the workflow going in interactive sessions, not in `--no-interactive` runs | The `aidlc` agent is active | No status line; no session-end or pre-compaction hooks |
| Kiro IDE | Numbered prose | Partly: Plan Approval, review-freeze, the state-transition check, and the terminal command check. The reviewer read-scope check is not a hook: while the check is on for the work, Kiro holds each Unit's reviewer to its Unit through a reviewer copy AI-DLC writes | Cannot hold the turn; the agent's own instructions keep the workflow going | The folder is trusted, the window was reloaded, and the `aidlc` agent is chosen (the doctor warns until hooks have run) | No status line |
| opencode | Numbered prose | Yes | Cannot hold the turn; the reminder is sent as a new prompt | The AI-DLC plugin is installed (the doctor checks it) | No session-end event. No status line |

Where there is no status line, use `/aidlc --status` (`$aidlc --status` on
Codex CLI) and the progress line at each gate. Each harness chapter under
[Running on other harnesses](harnesses/README.md) has the details.

---

## GitHub Copilot on Windows

Many workshops run Copilot in VS Code on Windows. Check these before the
day:

- **Install from a normal PowerShell window**, not one opened with "Run as
  administrator", then close and reopen VS Code so its terminals and hooks see
  the new PATH. See [Install](18-install-and-lifecycle.md#install) and
  [Windows PowerShell](18-install-and-lifecycle.md#windows-powershell).
- **VS Code version.** Run `code --version`: AI-DLC needs 1.130 or later. The
  doctor checks only the optional Copilot CLI version, not VS Code.
- **Folder trust.** The Copilot CLI runs repository hooks only in a folder its
  `trustedFolders` list in `config.json` covers (the folder or one above it).
  Run `copilot` once in the project folder and choose "Yes, and remember this
  folder for future sessions", or add the folder's full path yourself. The
  doctor reads the file where the CLI does (`%USERPROFILE%\.copilot` on
  Windows, or `COPILOT_HOME`) and warns when it does not cover the folder.
  VS Code never reads that list: its hooks run only in a trusted workspace
  with the Chat: Use Hooks setting on, which an organization can switch off.
  The doctor cannot see either, so check both in VS Code.
- **Run `aidlc` commands on their own.** At the start of the session, tell
  the agent: "Run each aidlc command on its own, without cd in front." During
  Code Generation, a command such as `cd C:\path && aidlc --status` is refused,
  while `aidlc --status` alone is allowed.
- **Answer by typing.** Type the number or your answer in the chat. Picker
  answers are refused while a workflow runs.
- **Run the [readiness pass mark](#before-the-workshop-the-readiness-pass-mark)
  on each Windows machine.** It is the only check that proves VS Code runs
  the hooks there.

For the rest of the Copilot setup, see
[AI-DLC on GitHub Copilot](harnesses/copilot.md).

---

## Related reading

- [Onboarding](onboarding.md) - the participant's first week
- [Multi-Team Construction and Workshop Mode](workshop-mode.md) - several teams building Units of one intent
- [Workflow Profiles](workflow-profiles.md) - every scope and when to use it
- [Writing a Vision Document](writing-inputs/vision-document-guide.md) and [Writing a Technical Environment Document](writing-inputs/technical-environment-guide.md) - the two pre-work notes
- [Troubleshooting](15-troubleshooting.md) - symptoms and fixes
