# AI-DLC on Antigravity

One install serves both Antigravity IDE and `agy` CLI. The engine tree lives in
`.aidlc/` (keeping `.agents/` free of framework internals), while
Antigravity-discovered surfaces emit into `.agents/`:

- `.agents/skills/` — orchestrator (`/aidlc`), generated stage and scope runners, and session skills
- `.agents/hooks.json` — lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`) running `.aidlc/hooks/aidlc-antigravity-adapter.ts`
- `.agents/rules/aidlc-onboarding.md` — Antigravity-specific onboarding mirror

The root `AGENTS.md` remains neutral and byte-identical to Codex, Cursor, Kiro,
Kiro IDE, and opencode so distinct harnesses coexist cleanly. Because Codex and
Antigravity both emit skills into `.agents/skills/`, they cannot coexist in the
same project (and Antigravity cannot share `.aidlc/` with Copilot or opencode).

## Prerequisites

- **Antigravity IDE** or **`agy` CLI** (verify with `agy --version`).
- **Bun** (for source/copy-channel installs): `brew install bun` or `curl -fsSL https://bun.sh/install | bash`. Native release installs run through `aidlc`.

## Setup

```bash
cd /path/to/your-project
aidlc config --harness antigravity
aidlc doctor
```

Open the project in Antigravity (or run `agy`) and invoke `/aidlc`.

## What differs on Antigravity

- **Hook working directory**: Antigravity runs hook commands from the folder containing `hooks.json` (`.agents/`), so each registered command uses `cd .. &&` before calling `.aidlc/hooks/aidlc-antigravity-adapter.ts`.
- **CamelCase protojson events**:
  - `SessionStart` injects context via `injectSteps[].systemMessage`.
  - `PreInvocation` (`invocationNum === 0`) records `HUMAN_TURN` from `lastUserInput` (deduplicated per conversation turn) because Antigravity has no `UserPromptSubmit` event.
  - `PreToolUse` denies via exit `0` + `{"decision":"deny","reason":"..."}`.
  - `Stop` continues via `{"decision":"continue","reason":"..."}` and respects `continuationActive`.
- **No `SubagentStart`/`SubagentStop` or `PostToolUse` stdout**: subagent attribution is tracked in a local ledger keyed on `invoke_subagent` `PreToolUse`/`PostToolUse`.
- **No `.agents/agents/` discovery**: the 14 expert personas remain in `.aidlc/agents/` and are adopted inline or passed into `invoke_subagent` briefs.
- **Questions**: while a workflow is `Status: Running`, `ask_question` is denied so answers stay in chat prose and record `HUMAN_TURN` reliably.
- **Directive size budget**: Antigravity's `run_command` truncates stdout above ~8–10 KB, so `harness.json` sets `directiveMaxBytes: 7500`. Larger rules bundles and the opening `conductor_persona` split cleanly across `load-steering` parts so opening JSON keys and `continue` receipts are never truncated.
- **No statusline**: use `/aidlc --status` and gate progress lines.
- **Swarm**: runs as subagent fan-out only (`AIDLC_USE_SWARM=1` is a loud no-op).
- **Plugins**: catalogue files are not used (`hostCatalogue: false`); Antigravity discovers plugins by directory or `plugins.json`.
