# AI-DLC on Devin CLI and Desktop

The Devin CLI integration is authored in `core/` and `harness/devin/`. The shared engine is projected with Devin-specific configuration, skills, and a hook adapter; shared source does not imply identical host behavior. `bun scripts/package.ts` generates local `dist/devin/` and `dist-release/devin/` outputs. Never hand-edit or commit generated distributions.

## Prerequisites

- **Devin CLI and Devin Local ≥ 3000.11.1** — older builds cannot grant
  `write` to custom subagent profiles through `allowed-tools`. Check the
  standalone CLI with `devin --version`; for Desktop, [check the bundled
  Devin Local binary](#check-the-devin-local-version).
- **Runtime** — a native AI-DLC installation uses the self-contained `aidlc` executable and does not require a separate Bun or Node.js installation. Source-copy tools and hooks under `dist/devin/` require Bun, including in the non-interactive hook environment. Select a release or local build that includes Devin support; this guide does not establish that the latest published asset contains PR #996.
- **Model & environment (user-level)** — model/env/effort are user-level on
  Devin, NOT in the project config. Set your model in
  `~/.config/devin/config.json` (or `%APPDATA%\devin\config.json` on Windows).
- **MCP servers (optional)** — `.devin/mcp_config.json` bundles the same five
  servers as Kiro: `context7`, `aws-mcp`, `aws-pricing`, `aws-iac`, and
  `aws-serverless`. All five MCP servers are disabled by default. Disabled
  registrations provide no tools to the session and do not start server
  processes. MCP availability is not a prerequisite for an AIDLC workflow.

## Install

For a native build containing Devin support, follow [Getting Started](../01-getting-started.md) and [Install and Lifecycle](../18-install-and-lifecycle.md), then run from the project root:

```bash
aidlc config --harness devin
aidlc doctor
```

A fresh project warns that there is no hook execution evidence until Devin runs the hooks; follow the next section rather than creating a marker yourself.

For source development, use the checkout containing the Devin changes and run `bun scripts/package.ts` before consuming `dist/devin/`. A fresh clone has no committed distribution to copy. The copy projection requires Bun; the native release projection uses the installed `aidlc` executable. Do not mix their hook commands or permission grants.

The project layout needs both `.devin/` and its sibling `aidlc/` workspace, plus the generated root `AGENTS.md` and `.gitignore` integration. Harness-specific onboarding lives in `.devin/rules/aidlc-onboarding.md`, loaded automatically through `trigger: always_on` frontmatter; the root `AGENTS.md` block carries only the shared neutral onboarding. Copy the whole generated copy tree only into a fresh test project. For existing projects, use the installation/refresh mechanism or carefully merge framework-owned content while preserving user configuration, local policy, and workspace records. Never overwrite an existing project's root files blindly.

Setup and refresh also manage one block in `.gitattributes`: GitHub and GitLab fold intent documents in request diffs while leaving the audit trail, intent list, and workflow state visible. Your own lines stay in the file and take precedence.

Apply the shipped ignore rules before running a workflow. Audit shards are deliberately versioned; personal configuration, per-user cursors, and machine-local runtime evidence are not.

## Approve hooks

Open the project in Devin Desktop and start a Devin Local chat, or run `devin`
in the project folder. Accept the AI-DLC hooks if Devin asks. To list loaded
hooks, use **Open customizations** in Devin Desktop (the new-tab menu or the
session's context menu), or [`/hooks` in Devin CLI](https://docs.devin.ai/cli/extensibility/hooks/overview).
Neither is an approval screen. If the hooks did not run, fully quit and reopen
Devin (`/clear` is not enough), then run doctor again. Before the first hook
run, missing SessionStart evidence is a warning, not a failure, unless a
human turn or hook heartbeat is already on record.

## Optional MCP setup

Review the server you want to use and supply its prerequisites before enabling
it. In `.devin/mcp_config.json`, change only that entry's `"disabled": true` to
`"disabled": false`. Leave unused servers disabled; the registry already ships
with the installation, so there is no separate example file to copy.

Alternatively, use the native project-scoped commands:

```bash
devin mcp enable -s project context7
devin mcp disable -s project context7
devin mcp list
```

The enable and disable commands are alternatives for the desired state, not
steps to run together. `/mcp` shows MCP status. After changing settings, restart
the session if needed before verifying the selected server. Live MCP
verification is optional and does not gate an AIDLC workflow.

- **Context7** — the existing HTTP header references `${env:CONTEXT7_API_KEY}`,
  Devin's documented environment-variable form. When opting in, export
  `CONTEXT7_API_KEY` in the shell that starts Devin, or put a literal header in
  the gitignored `.devin/mcp_config.local.json`. Never commit a literal key or
  put it in shell history. If the variable is unset, Devin sends the header
  empty and does not warn in `devin mcp list`; Context7 then serves the call
  anonymously (its unauthenticated tier), so a missing key shows up as
  free-tier limits, not as an error. An invalid key is rejected
  (`Invalid API key …`).
- **AWS servers** — install `uvx` and the chosen package's supported Python
  runtime, and supply appropriate AWS credentials and permissions when enabled.
  The shipped AWS proxy endpoint and metadata retain `us-east-1`; review them
  for your account. Missing credentials are not a substitute for `disabled: true`.
- **Package versions** — the four `@latest` launchers are retained to match
  Kiro. Enabling a server can resolve a changing third-party package version;
  default-off behavior is not dependency pinning or a supply-chain lock. You
  may pin your own enabled configuration to reviewed versions.
- **Permissions** — MCP tool calls are not blanket-pre-approved. Enabling a
  server and approving its tools are separate decisions; approve only the tools
  or servers you intend to use, subject to Devin's effective permission mode
  and user/team policies.

The project registry `.devin/mcp_config.json` is shared with the team. Keep
personal MCP settings and credentials in `.devin/mcp_config.local.json` and
keep that file gitignored. User-wide MCP configuration lives in
`~/.config/devin/mcp_config.json` (`%APPDATA%\devin\mcp_config.json` on Windows).
Use personal settings for individual choices without changing shared defaults;
inspect local and user configurations when checking the effective server state.

**Existing installs:** these flags apply to the shipped defaults, not an
automatic migration. Before replacing or merging configuration, preserve custom
server entries and deliberate enablement choices. To adopt default-off behavior
in an existing install, explicitly set `disabled: true` on the relevant entries
and inspect local/user overrides. Do not delete your configurations.

## Use

Invoke the orchestrator with `/aidlc` followed by a scope or description — same
commands as the Claude harness (`/aidlc --status`, `/aidlc --help`, …). Stage
runners are explicit-only: `/aidlc-domain-design`, `/aidlc-bugfix`, etc.

## What's different on Devin

- **No custom statusline** — Devin has no `statusLine`/`status_bar` config
  field. Run `/aidlc --status` on demand for the current phase, stage, progress,
  and optional local-session usage.
- **Welcome message** — delivered via the SessionStart hook's
  `additionalContext` (Devin has no equivalent broadcast field).
- **Structured gates** — render via Devin's native `ask_user_question` tool
  (per `question-rendering.md`). Gate semantics live in the engine.
- **Subagent dispatch** — the ensemble protocol uses `run_subagent` with a named `profile` and native task text. Native-field translation, background completion, and reviewer attribution (a foreground reviewer window: a per-unit reviewer must be dispatched in the foreground with no background subagent pending, or the dispatch is refused with a remedy) are implemented and accepted live; their remaining [limits and follow-ups](../../reference/research/devin/07-subagent-lifecycle-and-ensemble.md) are recorded per finding. Shipped AI-DLC custom profiles
  carry `model: inherit`, so every agent runs on your session's model and
  effort. Measured on devin 3000.11.92: a profile with no `model:` runs the
  **default subagent model** instead (the documented router default is
  SWE-1.6; an org/enterprise admin can select another model in **Default
  subagent model**, or **None** to disable subagents), while `inherit`
  follows the parent's model. `model: inherit` is not documented by Devin and
  was measured on Devin CLI 3000.11.92. To pin one agent to
  a fixed model, run `aidlc config models --agent <name> --model <id>` with a
  full model ID from `devin models list` (Devin carries effort inside the ID,
  e.g. `claude-sonnet-5-medium`). `/aidlc --doctor` reports each profile's
  model and checks pins against the account's list, but does not inspect the
  effective organization setting/model. See
  [Devin model resolution](https://docs.devin.ai/cli/subagents#which-model-does-a-subagent-use).
- **Subagent tool restriction** — the Devin projection adds an explicit
  `allowed-tools` list to every shipped core agent profile, excluding
  `run_subagent`, `read_subagent`, and `skill`; the parent conductor owns
  dispatch. This enforces direct tool exclusion independently of the default
  nesting depth. The retained `disallowedTools: Task` metadata is for other
  harnesses and is not the Devin enforcement mechanism. Devin documents
  `allowed-tools` as a restrictive list (all tools when omitted; `tools` is an
  alias), and always withholds `ask_user_question` from subagents. Shell and
  external-service behavior still depend on host permissions; this is not a
  general sandbox. This profile-level tool availability is distinct from the
  project permission auto-approval list in `.devin/config.json`. See
  [Devin profile fields](https://docs.devin.ai/cli/subagents#frontmatter-fields).
- **Method ambient context** — `.devin/rules/aidlc.md` has `trigger: always_on` and provides a short pointer to active-space memory. It does not import the pointed-to files. AI-DLC's resolver loads the actual method from `aidlc/spaces/<space>/memory/`.
- **Hook wiring** — `.devin/hooks.v1.json` is the hooks object itself, without a `hooks` wrapper. Seven lifecycle kinds route through the adapter. Devin's optional session usage does not use Claude's transcript or workflow ledger.
- **Permissions** — `.devin/config.json` pre-approves reads, edits, writes,
  search, subagent dispatch, structured questions, web search, and web fetch.
  Copy installs pre-approve the `aidlc.ts engine` prefix, the dispatcher's
  listed read-only commands, the top-level `aidlc.ts --help` and `help`
  prints, and each approved `.devin/tools/` script in both
  `bun` and `bun run` spellings; native installs pre-approve
  the installed `aidlc engine` command prefix, its listed read-only
  commands, and `aidlc --help`/`aidlc help`. General Bun, Git, Node, npm, npx,
  and uvx commands are not blanket-pre-approved. Personal overrides live in
  `.devin/config.local.json` and `.devin/mcp_config.local.json` (both
  gitignored).
- **Team board** — `/aidlc team-board` uses the existing trusted engine
  route on both install channels, including when you name a space, intent,
  or snapshot. It does not advance the workflow.
- **Issue reports** — `/aidlc-issue-report` uses the shared redacted
  report. A native install does not need Bun on PATH. The report includes
  available AI-DLC records, not Devin's chat transcript or usage files.

### Optional session usage

Set `AIDLC_DEVIN_USAGE=1` in your own environment **before starting Devin
CLI**, then run `/aidlc --status` in the conversation. Usage is off by default;
`AIDLC_DISABLE_USAGE_TRACKING=1` also turns it off. AI-DLC reads the database
only on request, using the current conversation ID from Devin's hooks. A
terminal command outside that conversation does not substitute the most recent
session. Nothing is copied into the project or its issue reports.

On Linux and macOS the database defaults to `$XDG_DATA_HOME/devin/cli/sessions.db` (or
`~/.local/share/devin/cli/sessions.db` if `XDG_DATA_HOME` is unset). On native
Windows it defaults to `%APPDATA%\devin\cli\sessions.db`. Set
`AIDLC_DEVIN_SESSIONS_DB` in your own environment to an absolute local path
to override it. The reader checks
the local session's workspace and supports the observed Devin CLI 3000.17.16
schema; a missing, busy, or incompatible database shows usage as unavailable.
Run `/aidlc --doctor` in the conversation to diagnose the source.

These totals cover the local Devin conversation up to the latest counters
saved at the time of the check, including resumed turns and subagent calls,
not just AI-DLC work. Cached tokens are separate from uncached input. Context
input already includes cache reads; do not add them to it. Optional counters
sum only reported values. AI-DLC does not assign these tokens to workflows,
stages, or agents.

**ACU usage unavailable** is not zero cost. Neither the DB's ACU nor credit
field has been validated against an independent meter; AI-DLC does not turn
tokens into ACUs or use them to estimate charges.

### Permission and guard boundaries

The shipped configuration uses an allow-list only; it does not enforce a
general prohibition on destructive commands. Removing the previous deny rules
also removes their explicit restrictions on `sudo`, matching `rm -rf` commands,
and matching `.env*` writes. An unmatched operation follows Devin's effective
permission mode and other configured rules; absence from the allow-list is not
an unconditional denial.

AI-DLC guard hooks implement workflow-specific checks for state transitions, review scope, frozen review artifacts, and approval before code generation. Enforcement depends on the adapter's supported tools, payloads, identity, and error paths; reviewer-specific read/search enforcement is attributed through the foreground reviewer window (accepted live; see the findings for the open follow-ups, including that the window opens only when the conductor's dispatch record is well-formed). These are not a general destructive-command security boundary or a replacement for Devin permission policies, organization controls, or OS sandboxing. See [Approve hooks](#approve-hooks) for how to list loaded hooks and collect execution evidence.

The allow-only shape and broad file-tool grants follow Claude Code;
framework-scoped shell grants follow both Claude Code and Kiro CLI. This does
not copy Kiro's explicit recursive-`rm` and `git push` denials.

`read_config_from` states an explicit decision for every documented
compatibility-import source: `agents_standard` is `true` (it is how Devin
reads the project's root `AGENTS.md`; it also admits `AGENTS.local.md`,
`AGENT.md`, and `.windsurfrules`), and `windsurf` is `true` because Devin
builds before 3000.11.92 also gate `.devin/rules` delivery on that switch —
with it `false` the always-on rules are listed but never reach the chat. The
side effect: Devin also imports a Windsurf/Devin Desktop user's own
`.windsurf/rules`, `.windsurf/skills`, `~/.codeium/windsurf/skills`, and
`~/.codeium/windsurf/mcp_config.json`. The other five sources are `false`
because a sibling AI-DLC harness installed in the same project would
otherwise re-import the same skills under prefixed names — a
`.github/skills/aidlc` twin turns `/aidlc` into `/devin:aidlc` +
`/github:aidlc` — and start its MCP registries.
To re-enable a source deliberately: on 3000.10.21 through 3000.11.3 the
**user** config (`~/.config/devin/config.json`, `%APPDATA%\devin\config.json`
on Windows) overrides the project file for this setting, contrary to Devin's
documented precedence; from 3000.11.92 a `false` at any layer wins, so the
change must go in the project file instead. Turning `claude` on also loads
`.claude/settings.json` hooks, so a Claude Code AI-DLC install in the same
project runs its hooks too. `devin skills list` and `devin mcp list` show
the effective result.

For existing installs, review the generated configuration before applying or
merging it. Preserve deliberate local/team policy; local or user-level grants
may still pre-approve commands or MCP tools removed from these shipped
defaults. No workflow-record migration is required.

## Known limitations and upgrade checks

The [Devin engineering findings](../../reference/research/devin/index.md) distinguish implemented behavior from open acceptance gaps. Native dispatch field translation and background terminal bookkeeping were accepted live; reviewer-specific read/search identity was accepted live on 2026-09-20 with four follow-up findings open; a configured hook or completion row does not establish these guarantees. Question-response compatibility does not make an unknown or skipped choice an approval. Desktop installation discovery proves only that an OS-appropriate application path exists; it does not verify that Desktop launched or that the current workflow ran inside it, and a version check is not a full workflow certification.

Use the [regression and evidence checklist](../../reference/research/devin/14-regression-and-evidence.md) when AI-DLC or Devin changes. Historical runs and synthetic fixtures retain their original scope; this documentation does not claim a fresh interactive acceptance run.

## Day-to-day workflow

### Resume a Devin session or resume AI-DLC work

A Devin session holds the conversation. An AI-DLC intent holds the work:
its stage, decisions and approvals, audit trail, and artifacts under `aidlc/`.
Closing a chat is not the same as parking an intent. If you want to stop the
workflow explicitly, run `/aidlc park` and let it report where it stopped.

- **Devin CLI:** local sessions persist on disk. From the same project
  directory, run `devin -c` to continue the most recent session there,
  `devin -r` to pick a session, or
  `devin -r <session-id>` to reopen a specific one. Inside the running CLI,
  `/ls` lists recent sessions in that directory and `/resume` opens the session
  picker. These are Devin commands, not AI-DLC commands. For the flags your
  installed build exposes, see `devin --help`. See the [Devin CLI overview]
  and the [Cognition partner workshop's session commands].
- **Devin Desktop:** open your project, then select the existing **Devin
  Local** session in the [Agent Command Center] if you need its conversation.
  Use a new Devin Local session in the same workspace if you just need the
  saved AI-DLC work. Do not enter CLI session-picker commands in the Desktop
  chat or assume a CLI session will appear in Desktop's session list.

In either host, run `/aidlc --status` to confirm what the chat is working on,
then `/aidlc --resume` to continue that intent from disk. If nothing is
selected or the wrong intent is selected, select it first as shown below.
A new conversation does not recover decisions that were only discussed and
never saved to the project. See [Session Management](../11-session-management.md).

[Devin CLI overview]: https://devin.ai/cli
[Cognition partner workshop's session commands]: https://github.com/Cognition-Partner-Workshops/workshop-content/blob/main/courses/foundations/product/local/devin-cli-tour.md#session-management
[Agent Command Center]: https://cognition.com/blog/introducing-devin-desktop

### Switch AI-DLC intents without switching Devin sessions

In the current Devin CLI or Desktop chat, enter these one at a time:

```text
/aidlc intent
/aidlc intent <intent-slug>
/aidlc --status
/aidlc --resume
```

The first command lists intents in the current space and marks the active one.
The second changes the AI-DLC binding for **this** chat; it does not switch the
Devin transcript or check out a different Git branch. If the intent is in a
different AI-DLC space, first use `/aidlc space switch <space-name>`.
AI-DLC spaces are not Devin Desktop Spaces. When working in parallel, use
separate chats for separate intents and verify the checkout before editing:
an intent binding does not isolate the files two chats share. See
[Spaces and Intents](../03-spaces-and-intents.md#switching-between-intents).

### Preview Markdown artifacts in Devin Desktop

Open the `.md` artifact from `aidlc/` in the **editor**, not the chat input.
With that tab selected, look in the Command Palette for **Markdown: Open
Preview** or **Markdown: Open Preview to the Side**. The side-by-side option
keeps the editable source beside the rendered approval artifact. These are
[Markdown editor actions](https://code.visualstudio.com/docs/languages/markdown#markdown-preview)
in the VS Code-style IDE, not Devin slash commands. If your Desktop build or
editor configuration does not offer them, read the source or open the file
in another Markdown-capable editor. Previewing a file does not approve a stage;
give the decision in the AI-DLC chat.

## Git integration

Use Git from your terminal or from the integrated terminal in Devin Desktop.
Before editing or committing, use `git status -sb` to confirm the branch and
`git diff` to review the work. When ready to record it, stage only intended
paths with `git add -- <paths>`, check `git diff --cached`, and commit. Push
the reviewed branch and open a pull request according to your team's process.
If AI-DLC has already created commits as part of the approved plan, inspect
them with `git log --oneline` and `git show` rather than committing the same
work again. A commit or pull request does not supply an AI-DLC stage approval.

- **One repo or a monorepo:** work from the Git root that contains `aidlc/`.
  Review and commit the relevant code and shared `aidlc/` records together on
  the intended branch. Packages in the monorepo do not need separate commits
  just because they live in separate directories.
- **Several sibling repos:** open the common AI-DLC workspace in Devin. Run
  `git -C <repo-path> status -sb` and `git -C <repo-path> diff` for each affected
  repo, then stage, commit, and push separately in each, using its own branch
  and remote. Cross-link related pull requests and record any rollout order.
  The shared intent record lives once in the parent workspace's `aidlc/`.
  If the team versions that workspace, commit its shared AI-DLC changes there
  without adding the child repos; otherwise the record remains on local disk.

The shared records include state, audit shards, memory, code knowledge, and
artifacts. Keep per-user cursors, machine-local runtime, and credentials out
of Git. See [workspace layouts](../03-spaces-and-intents.md#one-repo-or-a-monorepo)
and [what to commit](../03-spaces-and-intents.md#whats-committed-and-whats-not).

The Devin ignore template (`harness/devin/dot-gitignore`) ignores both
`aidlc/.aidlc-engine/` and nested `.aidlc-engine/` directories under Intents
so machine-local runtime and transport files stay out of commits. If
`respect_gitignore: true` is set in your Devin CLI user config, or
**Devin Local > Gitignore access** is off in Devin Desktop, Devin may refuse
native writes to those ignored transport files and the Intent can stall.

Devin CLI reads `respect_gitignore` only from user config: on Linux and macOS,
`$XDG_CONFIG_HOME/devin/config.json` (or `~/.config/devin/config.json` if
`XDG_CONFIG_HOME` is unset); on Windows, `%APPDATA%\devin\config.json`.
Devin CLI ignores this setting in `.devin/config.json` and `.devin/config.local.json`.

Until AI-DLC supports a different write transport, you can set
`"respect_gitignore": false` in your Devin CLI user config or turn on
**Devin Local > Gitignore access** in Devin Desktop. This does not change
what Git ignores, but it weakens Devin's protection for other ignored files,
including files that may contain secrets, such as `.env`.

## Doctor

Run `/aidlc --doctor` after install. It checks the adapter and the four wiring
files (`hooks.v1.json`, `config.json`, `mcp_config.json`, and `rules/aidlc.md`),
checks the Devin CLI version, and verifies hook execution evidence: the
SessionStart adapter writes `.devin/.aidlc-session-start.local.json` after a
successful run. If the marker is absent and there is no human turn or hook
heartbeat on record, doctor warns without failing this check: either you have
not opened a Devin session here yet or the hooks did not run. Doctor fails
this check if the marker is absent after a human turn or heartbeat, or if it
is unreadable or invalid. Fix a failing `Devin hook dispatch` row first,
then follow [Approve hooks](#approve-hooks) and rerun doctor. If evidence is
still missing, check `.devin/hooks.v1.json`, the hook runtime, and write access
to `.devin/`. A valid marker is historical execution evidence only; it does not
verify current hook approval. When the marker carries the Devin session id that produced it
(newer adapters record `sessionId` beside `lastRun`), doctor also compares it
with the audit trail: if a newer human turn was recorded under a different
session with no fresher marker, hooks may have stopped dispatching and doctor
warns (non-failing) to check the dispatch row and fully quit and reopen Devin.
A separate `Devin hook dispatch` row is a side-effect-free probe — it never
runs a hook — that replays every core-hook command the adapter can emit in
compiled mode through the dispatcher's grammar and the installed hook files,
so a broken adapter↔dispatcher contract (blocked guards, silently skipped
advisory hooks) fails even before any SessionStart evidence exists; when it
fails, refresh the install with `aidlc config` or upgrade AI-DLC. The marker path is ignored by the shipped `.gitignore`;
existing installs must update the adapter and doctor together, merge the new
ignore entry, and fully quit and reopen Devin to generate evidence. The MCP check
verifies registry presence, not live MCP availability; disabled servers do not
fail it. `/aidlc --doctor` also reports the `Devin subagent model` row: the
`model:` value each shipped profile carries (a profile with none warns — it
would run the organization's default subagent model, not the session's), and
whether a pinned ID appears in the account's `devin models list`. It does not
inspect the effective organization setting/model.
Two "Devin compatibility imports" rows report the `read_config_from`
isolation separately for the project file and the user-level config — the
project row warns when `.devin/config.json` leaves a documented source at
Devin's default, and the user row is version-aware: it warns when
`~/.config/devin/config.json` re-enables one and the build still lets the
user layer win (before 3000.11.92, or the version is unknown), and reports a
clean pass on ≥3000.11.92 where the project's `false` prevails.

The `Devin respect_gitignore` row checks only the
[Devin CLI user config](#git-integration), not either project config file.
If the user config explicitly sets `respect_gitignore: true`, doctor names
the config file and explains the workaround and its trade-off. A pass only
means doctor did not find `true` in that file; it does not verify the
Desktop Gitignore access setting.

`/aidlc --doctor` reports Devin host health as three separate rows. `Devin
host availability` passes when either the standalone CLI (PATH) or the Devin
Desktop editor application is found, and fails when neither exists. The
standalone CLI row is PATH-only and enforces the version floor: a missing CLI
is a warning because Desktop-only use is supported, while a discovered CLI
that is broken, unparseable, or below the floor is a hard failure even when
Desktop is also installed — installed but unsupported is never silently
accepted. The `Devin Desktop installation` row checks the actual editor
application at OS-appropriate paths (`%LOCALAPPDATA%\Programs\Devin\Devin.exe`
then `%ProgramFiles%\Devin\Devin.exe` on Windows, `/Applications/Devin.app`
then `~/Applications/Devin.app` on macOS, `/usr/bin/devin-desktop` then
`/usr/share/devin-desktop/devin-desktop` on Linux — the `devin-desktop`
package's launcher/application paths); absence is a warning because CLI-only use is
supported, and a found path is filesystem evidence only — it does not verify
that Desktop launched or hosted the current session.

### Check the Devin Local version

Find the installation of Devin Desktop you actually open and run the bundled
agent executable with `--version`. Common locations:

| OS | Command |
| --- | --- |
| Linux (package install) | `/usr/share/devin-desktop/resources/app/extensions/windsurf/devin/bin/devin --version` |
| macOS | `"/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin" --version` |
| Windows (per-user install, PowerShell) | `& "$env:LOCALAPPDATA\Programs\Devin\resources\app\extensions\windsurf\devin\bin\devin.exe" --version` |

Adjust the installation root if needed. If the bundled agent is older than
**3000.11.1**, update Desktop, fully quit and reopen it, and start a new Devin
Local chat. This checks the installed bundle, not an already-running agent or a
remote session. The editor's About version and a bare `devin --version` can
report different versions and do not identify the agent serving that chat.

Existing installs should update AIDLC, refresh the shipped agent profiles and
onboarding while preserving intentional local customizations, and restart
Devin CLI. The engine moves local session records into
`aidlc/.aidlc-engine/sessions/` and regenerates the active-memory copy under
`aidlc/.aidlc-engine/active-memory/`; do not copy these files by hand.
Continue editing the space's own `memory/` files. Keep personal checkout
paths, URLs, or branches in `aidlc/repos.local.json`, not in the shared
`aidlc/repos.json`.

| Earlier location | After refresh |
| --- | --- |
| `aidlc/.aidlc-sessions/`, including `questions/` | `aidlc/.aidlc-engine/sessions/`; `pin-target` stays at its old path for compatibility. |
| `aidlc/active-memory/` | `aidlc/.aidlc-engine/active-memory/`; the engine removes obsolete generated copies, not team-authored files. |
| `aidlc/.aidlc-clone-id` and top-level claim records | `aidlc/.aidlc-engine/clone-id` and `aidlc/.aidlc-engine/units/`. |
| Devin's `.devin/.aidlc-session-start.local.json` | Unchanged; this is a local hook-health marker, not a session record. |
| Devin's `.devin-plugin/` package metadata and composed plugin records in `.devin/tools/data/` | Unchanged; plugin install and refresh still own these separately from workspace session records. |

Historical `devin doctor --json` checks reported CFG005 warnings for retained `display_name`, `examples`, `disallowedTools`, and `maxTurns` fields on custom profiles. These fields serve the shared AI-DLC metadata contract, not Devin-native enforcement. The native `allowed-tools` list supplies direct tool restrictions. Recheck current host diagnostics after an upgrade rather than stripping shared metadata merely to silence a warning.

## Regenerating

```bash
bun scripts/package.ts devin          # regenerate dist/devin from core/ + harness/devin/
bun scripts/package.ts --check        # independent-build determinism (every harness)
```

The Devin copy-tree engine TypeScript parity is checked by `tests/unit/t331-devin-packaging.test.ts`. Markdown receives harness substitutions and frontmatter additions; native projections rewrite invocation surfaces. `--check` proves independent-build determinism, not live host behavior or equality with an existing checked-in distribution.

## Next steps

Installed and hooks approved? The methodology is the same on every harness —
keep going with the neutral chapters:

- [Your First Workflow](../02-your-first-workflow.md) — an annotated end-to-end run.
- [Phases and Stages](../04-phases-and-stages.md) — the 5 phases and 33 stages.
- [Scopes, Depth, and Test Strategy](../05-scopes-and-depth.md) — right-sizing a run.
- [Glossary](../glossary.md) — every term defined.

Other harnesses: [AI-DLC on Codex CLI](codex-cli.md) · [AI-DLC on Cursor](cursor.md) · [the harness family index](README.md).
