# AI-DLC on Codex CLI

The Codex runtime is one of the framework's harness distributions, for the
OpenAI **Codex CLI** harness. One deterministic core, many harnesses: the
engine, state machine, audit log, graph, swarm referee, and learnings gate are
byte-identical across every distribution — only the shell differs. The
source/development tree is **generated** into ignored local `dist/codex/` from
`core/` + `harness/codex/` by `bun scripts/package.ts codex`; never hand-edit it.

The project's `.codex/config.toml` sets `developer_instructions` to the Codex
onboarding, as documented in the
[Codex configuration reference](https://developers.openai.com/codex/config-reference/).
A trusted-project Codex session receives this onboarding without reading a file.
`.codex/onboarding.md` keeps the same content as a human-readable copy. The
harness-neutral root `AGENTS.md` block lists that copy and is shared with other
installed harnesses whose engine directories differ.

In a fresh Codex session ask for the AI-DLC commands for this harness — the answer
should name `$aidlc` and `.agents/skills/` without reading `.codex/onboarding.md`;
`$aidlc --doctor` verifies the readable copy.

### Root instruction overrides

In each directory, Codex checks `AGENTS.override.md` before `AGENTS.md` and
selects the first existing file (see
[Codex's file selection](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/core/src/agents_md.rs)).
An empty or whitespace-only override contributes no instructions; it does not
fall back to `AGENTS.md`. A directory named `AGENTS.override.md` is not selected,
while a symlink to an instruction file is.

Doctor checks the root file Codex selects and names it when an override takes
precedence. A missing or changed AI-DLC block produces an advisory warning.
It also reports damaged blocks in `AGENTS.md` that would stop config or refresh,
even when Codex loads the override. Doctor does not edit either file.

`AGENTS.override.md` stays yours: AI-DLC never writes it, and config and session
start keep AI-DLC's block in `AGENTS.md`. Copying that block into the override is
optional, because Codex gets AI-DLC's own instructions from `.codex/config.toml`
either way. If you want Codex to read the block too, copy the
`<!-- BEGIN AI-DLC:agents -->` through `<!-- END AI-DLC:agents -->` block from
`AGENTS.md` into the override, keeping your own text, and copy it again after an
update changes it. For a damaged or duplicate block, replace that block and its
broken marker lines rather than adding another copy.

## Prerequisites

- **Codex CLI >= 0.145.0** - earlier releases defer compact-source
  `SessionStart` after a mid-turn auto-compaction, so one model continuation
  can run without the restored workflow mission. Releases before 0.139.0 also
  lack reliable subagent role attribution and hyphenated agent-TOML resolution.
  `/aidlc --doctor` advises on the pin. Check with `codex --version`.
- **bun** only when generating or running the source/development `dist/`
  projection or the versioned manual-copy runtime. Native installs are
  self-contained.
- **A Git repository for the target project** — Codex discovers project
  `.codex/hooks.json` only inside one. The native installer and AI-DLC runtime
  themselves do not depend on Git.
- **A model provider** — the shipped project `config.toml` does not select one.
  Codex inherits provider, credentials, model, context window, and reasoning
  effort from `~/.codex/config.toml`. Agent roles inherit the selected model;
  balanced reviewers retain only their medium reasoning-effort cap.
  Configure the model provider in that user-level file; Codex ignores
  project-level `model_provider` and `model_providers`. Other settings, such as
  `model`, in a trusted project's `.codex/config.toml` take precedence over user
  configuration, so add project-level model keys only for intentional shared
  overrides.

## Install

### Native channel (recommended)

```bash
tmp="$(mktemp -d)"
curl -fsSL \
  https://github.com/awslabs/aidlc-workflows/releases/latest/download/install.sh \
  -o "$tmp/install.sh"
sh "$tmp/install.sh"
rm -rf "$tmp"
cd your-project
aidlc config
aidlc doctor
codex
```

The installer verifies the release metadata, executable, and all-harness runtime archive against the published SHA-256 checksums. The installed runtime does not require Bun, Node.js, or Git. Harness selection happens in `aidlc config`.

On Windows, download `install.ps1`, allow scripts in that PowerShell window
with `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force`, and run
`& $installer`. See [Windows installation](../18-install-and-lifecycle.md#windows-powershell)
for account scope, automatic User PATH registration, and `-NoModifyPath`.
For an air-gapped package, use
`install.sh --from <release-directory> --offline` on Unix or
`& $installer -From <release-directory> -Offline` on Windows, after the same
`Set-ExecutionPolicy` line.

`aidlc config` projects the Codex shell, merges the AI-DLC blocks in `.gitignore`
and `AGENTS.md`, and writes `.codex/config.toml`, hooks, permission rules, and
the matching `.codex/trust-seed.toml`. Codex requires one project-specific hook
trust action before those hooks run:

- Start `codex` and choose **Trust all and continue** at the hooks dialog (if
  you passed it, type `/hooks` in Codex, press `t` to trust all, then press
  Esc; it counts for your next message in the same chat); or
- Replace `<PROJECT_DIR>` in `.codex/trust-seed.toml` with the absolute project
  path and merge its complete `[hooks.state]` set into
  `$CODEX_HOME/config.toml`. Replace an existing set for that hooks path rather
  than appending duplicate TOML tables.

Keep the generated `.codex/config.toml` project-scoped; do not merge it into
`~/.codex/config.toml`, because `developer_instructions` carries this project's
AI-DLC onboarding. Keep provider and model settings in your user config. Then
run `$aidlc --doctor` in Codex.

The generated `sandbox_mode = "workspace-write"` is a top-level TOML setting,
not a member of `[shell_environment_policy]`. AI-DLC tracks it as one of its own
entries alongside `developer_instructions`: provider answers leave it unchanged,
and a refresh keeps a value you set (with a note when a release ships a
different one) and puts the shipped value back when the key was removed; the
rest of the file stays yours. Selecting the current provider removes only
attributable legacy Bedrock defaults; it does not change the sandbox policy.

### Versioned manual-copy alternative

Download and extract a specific release's `aidlc-copy-runtime-X.Y.Z.tar.gz` as described in
[Install and Lifecycle: Copy Channel](../18-install-and-lifecycle.md#copy-channel),
then set `RUNTIME_ROOT` to the extracted `runtime/` directory.

A project whose step 2 ran on AI-DLC 2.11.1 or later skips step 1: to move it to
a newer release, set `RUNTIME_ROOT` to that release's extracted `runtime/` and
run step 2. Running step 1 again replaces the plugin choices and setup answers
the project recorded, and the setup asks its questions again. Any other copied
project follows [Copy Channel](../18-install-and-lifecycle.md#copy-channel).

1. Copy the distribution into your project (which must be a **git
   repository** — Codex only discovers a project `.codex/hooks.json` inside
   one):

   The copy replaces .codex/config.toml, hooks.json and rules/default.rules; keep the project's own first.

   The copy can replace the rules in org.md and phases/ under aidlc/spaces/default/memory/: save those files first, or take them back from git after.

   The aidlc/ folder is the workspace shell (spaces/default/memory): a sibling of .codex/, not inside it.

   ```bash
   mkdir -p your-project/.codex/before-aidlc
   if [ -f your-project/.codex/config.toml ]; then
     cp your-project/.codex/config.toml your-project/.codex/before-aidlc/config.toml
   fi
   for f in hooks.json rules/default.rules; do
     if [ -f "your-project/.codex/$f" ] && [ ! -f "your-project/.codex/before-aidlc/$(basename "$f")" ]; then
       cp "your-project/.codex/$f" "your-project/.codex/before-aidlc/$(basename "$f")"
     fi
   done
   cp -R "$RUNTIME_ROOT/codex/.codex/." your-project/.codex/
   if [ -f your-project/.codex/before-aidlc/config.toml ]; then
     cp your-project/.codex/before-aidlc/config.toml your-project/.codex/config.toml
   fi
   cp -R "$RUNTIME_ROOT/codex/.agents/." your-project/.agents/
   cp -r "$RUNTIME_ROOT/codex/aidlc/"   your-project/aidlc/
   ```

   The copy replaces `.codex/config.toml`, `.codex/hooks.json` and
   `.codex/rules/default.rules`, so the block first saves the project's own in
   `.codex/before-aidlc/` (inside `.codex/`, so a project that keeps `.codex/` out
   of git keeps the copies out too; a `hooks.json` or `default.rules` saved by an
   earlier run is kept, so a re-copy never writes over it), then puts its
   `config.toml` back: step 2 adds AI-DLC's settings to it and keeps yours. `hooks.json` and `default.rules` are
   AI-DLC's in a Codex project (step 2 stops with a conflict while either differs
   from the shipped one), so if the saved copies held hooks or rules of your own,
   move them: Codex also runs the hooks in `~/.codex/hooks.json` and in `[hooks]`
   tables of `.codex/config.toml` (it warns at startup when one folder has both),
   and reads the rules in `.codex/rules/` and `~/.codex/rules/`, so a file of
   another name there, such as `.codex/rules/project.rules`, keeps yours. On a
   fresh install there is nothing to save. The `cp -R <src>/. <dst>/` form then copies the
   folder's contents whether `your-project/.codex` exists or not, on Linux, macOS
   and Git Bash alike.

   The `aidlc/` directory is the workspace shell — it ships the pre-built
   `aidlc/spaces/default/memory/` method tree the engine reads. It is a
   **sibling** of `.codex/`, so copy it separately (or copy the whole
   `$RUNTIME_ROOT/codex/` tree at once). `$aidlc --doctor` fails its "workspace shell
   ready" check if it is missing.

2. Run the copy's own setup once, from the project:

   ```bash
   bun .codex/tools/aidlc.ts config --from "$RUNTIME_ROOT" --harness codex
   ```

   It adds AI-DLC's lines to your `AGENTS.md` and `.gitignore`, after
   everything already there, and to the top of your `.gitattributes` (or
   creates them), before your first workflow:
   the per-clone audit shards under each intent's `audit/` are committed
   deliberately (each clone writes its own `<host>-<clone>.md`, so concurrent
   appends never git-conflict), while per-user cursors and machine-local
   runtime state stay ignored.

3. Trust the project and pre-seed hook trust. Codex never runs untrusted
   hooks (the `--dangerously-bypass-hook-trust` flag does not run them
   either). Either run one interactive TUI session and choose "Trust all and
   continue" at the hooks dialog, or pre-seed deterministically from the
   AI-DLC source checkout. Install its pinned development dependencies once,
   then generate the entries:

   ```bash
   bun install --frozen-lockfile
   bun scripts/package.ts codex trust --project "/abs/path/to/your project"
   ```

   The command prints ready-to-paste `[hooks.state]` entries for
   `$CODEX_HOME/config.toml`
   (each hash covers the hook's event, its matcher, its command, and its
   timeout, as Codex hashes them, not the path: the printed entries are exact
   for the copied `hooks.json`). The command serializes the complete
   output as TOML, so quoted paths, spaces, and Windows backslashes are
   preserved. If the hook manifest is not at `<project>/.codex/hooks.json`,
   pass its exact path explicitly:

   ```bash
   bun scripts/package.ts codex trust \
     --project "/abs/path/to/your project" \
     --hooks-json "/abs/custom path/hooks.json"
   ```

   Quote both arguments in the shell. `--hooks-json` is used verbatim as the
   Codex trust identity; do not normalize or replace it after generating the
   entries. Paste the command's complete stdout into the user config. If
   entries for the same `hooks.json` path already exist, replace that full set;
   do not append a second copy because duplicate TOML tables invalidate the
   entire config.

   Re-run this trust command whenever an AI-DLC upgrade changes `.codex/hooks.json`,
   including upgrades that add a new matcher. Replace the old tables before
   opening a fresh Codex session; otherwise Codex asks again about the changed
   hooks when it starts (seen on Codex 0.160.0).

4. Back in `your-project/` (step 3 ran from the AI-DLC source checkout), keep
   the shipped config at `.codex/config.toml` in the trusted project. Do not
   merge it into `~/.codex/config.toml`: its `developer_instructions` carries
   this project's AI-DLC onboarding. Verify with:

   ```bash
   cd your-project
   bun .codex/tools/aidlc-utility.ts doctor
   ```

Framework developers who
need the Bun-shaped projection can clone the repository, run
`bun install --frozen-lockfile` and `bun scripts/package.ts`, then use the
ignored local `dist/codex/` output. The source-checkout trust generator is
specific to those Bun-shaped hook commands and is not used by the native
runtime.

## Refresh and version skew

`aidlc update` updates the machine runtime but does not rewrite projects.
`aidlc doctor` compares the project runtime stamp with the selected engine.
Between workflows, preview and apply the project refresh:

```bash
aidlc config --dry-run
aidlc config
```

Config preserves user-owned content and reports local framework edits as
conflicts. A refresh while a workflow is open is done and says your open work
carries on. Upgrade and rollback remain safe during a workflow because they do
not touch project files. A refresh can change Codex hook identities, so
approve the new trust dialog or replace the matching trust-seed entries after
config when Codex requests it.

## Use

Invoke the orchestrator with `$aidlc` (or `/skills` → aidlc) followed by a
scope or description — same commands as the Claude harness (`$aidlc --status`,
`$aidlc --config [section]`, `$aidlc --help`, and related forms). Stage runners are explicit-only:
`$aidlc-domain-design`, `$aidlc-bugfix`, etc. (they are excluded from
implicit skill matching so 37 runner descriptions don't pollute the index).

## Harness differences vs Claude Code

- **Gates** render via the `request_user_input` tool when the shipped config
  flags enable it, with a numbered-prose fallback otherwise (answer with a
  number or free text). Gate semantics live in the engine either way. Codex
  still marks that picker as under development, so the shipped
  `.codex/config.toml` turns it on and turns off Codex's start-up warning
  about it; while you work in this project, that also hides the warning for
  any other under-development feature. For numbered prose gates in one
  session, start Codex with
  `codex -c features.default_mode_request_user_input=false`.
- **Status line, the project's choice**: workflow position rides the
  `update_plan` tool (the `task-progress` status line item) and
  `$aidlc --status`. AI-DLC's status line is off until someone chooses it: setup
  asks once, and `$aidlc --statusline on|off` (or `aidlc config --statusline
  on|off`) adds or removes AI-DLC's `[tui]` `status_line` line in the shared
  `.codex/config.toml`, for everyone working in the project. Codex has no
  per-person settings file in a project, so each person can instead add task
  progress to their own status line with Codex's `/statusline`.
- **A question box that runs out**: Codex closes its question box after
  about two minutes with no answer. Nothing is answered for you: when you
  come back, the same question is waiting in the chat.
- **Git under the sandbox**: `workspace-write` keeps `.git` read-only
  in-sandbox by design. Interactive sessions auto-escalate, and the shipped
  `.codex/rules/default.rules` pre-allows `git worktree`/`commit`/`add`.
  Headless runs (CI) need
  `writable_roots = ["<main repo>/.git"]` — template in the shipped
  `config.toml` (linked worktrees resolve into `<main>/.git/worktrees/*`,
  so it must be the main repo's `.git`).
- **Network under the sandbox**: the shipped `.codex/config.toml` sets
  `network_access = true` under `[sandbox_workspace_write]`, so a command
  Codex runs in its sandbox in this project can reach the network (to
  install packages or fetch dependencies), whatever your own Codex default
  is. To keep it closed in this project, set `network_access = false` there;
  a refresh keeps the value you set. For one session only, start Codex with
  `codex -c sandbox_workspace_write.network_access=false`.
- **Repos beside the workspace**: `workspace-write` lets Codex write only
  inside the folder you start it in. When a Unit you take changes repos that
  `repos.json` (or your `repos.local.json`) puts outside the workspace, the
  take says Codex's own step once: start Codex in the workspace with
  `codex --add-dir ../checkout-api --add-dir ../billing` (one `--add-dir`
  for each folder; checked against Codex CLI 0.166.0's `--help`). AI-DLC
  writes no sandbox setting for it; you choose which folders Codex may write.
- **Swarm floor = developer subagents**: one `aidlc-developer-agent`
  subagent per emitted Construction Unit, side by side, each working in the
  isolated worktree for that Unit's Bolt, with the same deterministic
  referee. They run inside your sandbox with your approval setting. The test
  command you approved they run through AI-DLC's own `swarm check`, which the
  shipped rules allow, so it runs without asking and outside the sandbox. `AIDLC_USE_SWARM=1` has no Workflow tool here
  and loud-degrades (`SWARM_DEGRADED` is audited).
- **Only what you type in the main chat counts as your reply.** Codex sends a
  subagent's brief, and every follow-up the agent sends it, through the same
  prompt hook as your messages, and does the same for its own reviewers
  (`/review`, auto-review), marked with the subagent's id or its own thread's
  transcript. AI-DLC never
  counts those as your turn: they do not satisfy an approval and are not read
  as your answer or your requested changes. If you switch to a subagent's own
  thread (`/subagents`) and type there, that message is for the worker, so it
  does not answer the main chat's question either.
- **Session lifecycle**: Codex has no SessionEnd event; an unclosed session
  is reconciled as an inferred `SESSION_ENDED` audit row at the next session
  start. After compaction, Codex emits SessionStart with `source=compact`;
  that supported event re-injects the workflow mission before the first
  post-compaction continuation. This immediate drain is why AI-DLC requires
  Codex >= 0.145.0.
- **A hook that fails on its own** (it throws, or its file cannot load) refuses
  nothing: your call goes ahead. Its error line is kept in
  `<record>/.aidlc-engine/hooks-health/<hook>.drops`, which `$aidlc --doctor`
  reads and names.
- **Artifact audit fidelity**: in headless `codex exec` runs the model often
  writes files via shell heredocs, which bypass the `apply_patch` hook
  matcher — `ARTIFACT_*` rows can be sparse. Interactive TUI sessions (where
  the system prompt mandates `apply_patch`) are the high-fidelity audit mode.
- **AIDLC rule layers** live at the workspace root under `aidlc/spaces/<active-space>/memory/` (one hand-editable source, identical on every harness). Codex has no ambient include for them: the engine reads the active space's files and hands each step its rules (`config.toml` ships `AIDLC_RULES_DIR` empty, which the engine reads as none, so a project copied from 2.11.0 refreshes with its own tool; a space an earlier release's line names is emptied by the next `aidlc config`). Codex's native `.codex/rules/` directory holds Starlark permission rules, distinct from the AIDLC method.
- **No welcome message**: the Claude harness renders the Phases/Stages/Scopes
  onboarding banner from `settings.json` `companyAnnouncements` at session start;
  Codex has no equivalent. The session-start path injects workflow context only.
- **MCP servers**: Codex reads MCP definitions from `[mcp_servers.<name>]`
  tables in `config.toml` (project `.codex/config.toml` or `~/.codex/config.toml`)
  — add the servers you need there. The shipped config declares **none** (the
  Claude harness ships five via `.mcp.json`; Codex ships zero by default).

## Regenerating

```bash
bun scripts/package.ts codex          # regenerate dist/codex from core/ + harness/codex/
bun scripts/package.ts --check        # build twice and byte-compare (every harness)
```

Core `.ts` files are byte-identical to their `core/tools/` and `core/hooks/`
sources (pinned by `tests/unit/t150-codex-packaging.test.ts`); prose carries the
`{{HARNESS_DIR}}` token the packager substitutes to `.codex` (plus the
`rules/` → `aidlc-rules/` rename), the one permitted transform class. The live
end-to-end journey is `tests/e2e/t-exec-codex-status.serial.test.ts` (gate:
`AIDLC_CODEX_EXEC_LIVE=1`).

## Next steps

Installed and trusted? The methodology is the same on every harness — keep going
with the neutral chapters:

- [Your First Workflow](../02-your-first-workflow.md) — an annotated end-to-end run.
- [Phases and Stages](../04-phases-and-stages.md) — the 5 phases and 34 stages.
- [Scopes, Depth, and Test Strategy](../05-scopes-and-depth.md) — right-sizing a run.
- [Glossary](../glossary.md) — every term defined.

Other harnesses: [Running AI-DLC on Kiro](kiro.md) · [AI-DLC on Cursor](cursor.md) · [the harness family index](README.md).
