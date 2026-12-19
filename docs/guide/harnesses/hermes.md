# AI-DLC on Hermes Agent

The Hermes runtime is one of the framework's harness distributions, for **Hermes Agent** — a CLI-based AI coding agent with native skill support. The framework ships one tree that Hermes reads from `.hermes/`.

One deterministic core, many harnesses: the engine, state machine, audit log, graph, swarm referee, and learnings gate are byte-identical across every distribution — only the shell differs. The source/development tree is **generated** into ignored local `dist/hermes/` from `core/` + `harness/hermes/` by `bun scripts/package.ts hermes`; never hand-edit it.

## Layout: the engine dir

- **`.hermes/`** — the AIDLC engine tree (tools, hooks + the Hermes adapter, agents, knowledge, scopes, sensors, aidlc-common, and `bin/aidlc-engine`, the Hermes CLI's command launcher). Hermes discovers skills at `.hermes/skills/`.
- **`AGENTS.md`** — the project-root file with method imports and Hermes-specific setup.

## Prerequisites

- **Hermes Agent CLI ≥ 0.1.0** — the verified line for hook registration, skill discovery, and `.hermes/` engine tree. Check with `hermes --version`.
- **bun** only when generating or running the source/development `dist/` projection or the versioned manual-copy runtime. Native installs use `aidlc`.
- **A model provider** — nothing in this install pins a model. Hermes works with your configured model provider (Ollama, OpenAI-compatible, etc.). Every AI-DLC agent uses the model and effort of your Hermes session, so choose them there.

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
aidlc config --harness hermes
aidlc doctor
```

### Versioned manual-copy alternative

Download and extract a specific release's `aidlc-copy-runtime-X.Y.Z.tar.gz` as described in [Install and Lifecycle: Copy Channel](../18-install-and-lifecycle.md#copy-channel), then set `RUNTIME_ROOT` to the extracted `runtime/` directory.

1. Copy the distribution into your project:

   ```bash
   mkdir -p your-project/.hermes your-project/aidlc
   cp -R "$RUNTIME_ROOT/hermes/.hermes/."  your-project/.hermes/
   cp -R "$RUNTIME_ROOT/hermes/aidlc/."   your-project/aidlc/    # the workspace shell — a sibling of .hermes/, not inside it
   ```

2. Run the copy's own setup once:
   `cd your-project && bun .hermes/tools/aidlc.ts config --from "$RUNTIME_ROOT" --harness hermes`.

3. Run `/aidlc --doctor`, then `/aidlc` followed by what you want to build.

Framework developers who need the Bun-shaped projection can clone the repository, run `bun install --frozen-lockfile` and `bun scripts/package.ts`, then use the ignored local `dist/hermes/` output.

## What's different on this harness

- **Skills discovered at `.hermes/skills/`**. Hermes natively discovers skills from this directory. All AI-DLC skills (orchestrator, per-stage runners, scope runners, session skills) are installed there.
- **Agents as native Hermes subagents**. Personas ship as `.hermes/agents/aidlc-*-agent.md`; Hermes's task tool targets them by name. Worker agents do NOT get the task tool and cannot delegate (no nested delegation).
- **Hook adapter at `.hermes/hooks/aidlc-hermes-adapter.ts`**. The adapter normalizes Hermes hook payloads to the core hook contract and forwards them. Hooks are registered via `.hermes/hooks/aidlc-hermes-hooks.json`.
- **Questions render as numbered prose options**. Hermes doesn't have a native picker tool; questions are rendered as numbered options with an "Other" choice.
- **Model selection via session**. Hermes runs every agent on the session's model. AI-DLC records model/effort policy for teammates on other tools, but it doesn't change the model in Hermes.
- **No statusline**; use `/aidlc --status` and the progress lines at gates.
- **Headless caveat**: under `hermes run` the session-idle enforcement nudge is advisory only; the forwarding loop is the only discipline. Never end a turn mid-workflow without either a gate question or a completed `report`.

## Hermes notes

- **State sync is conductor-owned**. State-file sync rides on the state tools (`aidlc-state.ts advance/approve` etc., dispatched by the engine's `report`), never on a hook. Keep a task list per stage for visibility (the stage protocol's TaskUpdate steps map onto it).
- **Stage visibility**: there is no statusline. Surface position with the Part 4 progress line after every gate, and `/aidlc --status` on demand.
- **Subagent delegation**: personas ship as native Hermes subagents (`.hermes/agents/aidlc-*-agent.md`); the Hermes task tool targets them by name. Their `.hermes/agents/` twins provide inline persona framing. Worker agents do NOT get the task tool and cannot delegate (no nested delegation).
- **Hook wiring**: Hermes registers hooks via `.hermes/hooks/aidlc-hermes-hooks.json` which maps hook events to the adapter commands.
- **The method include rides AGENTS.md `@`-imports**. The `@`-lines and the `.hermes/agents/` persona twins read `aidlc/.aidlc-engine/active-memory/`, the engine's git-ignored copy of the active space's method; `/aidlc space <name>` rewrites the copy, never the block.
- **Construction swarm is subagent fan-out only** (`AIDLC_USE_SWARM=1` is a loud no-op).

## Quick reference

| Command | Description |
|---------|-------------|
| `/aidlc` | Start or resume a workflow |
| `/aidlc --status` | Show current workflow position |
| `/aidlc --doctor` | Health-check the install |
| `/aidlc config` | Configure the project |
| `/aidlc intent <name>` | Switch between intents |
| `/aidlc space <name>` | Switch between spaces |

## Troubleshooting

**Hooks not running?**
- Ensure Hermes is started in the project folder (not a subfolder).
- Run `/aidlc --doctor` to see diagnostic output.
- Check that `.hermes/hooks/aidlc-hermes-hooks.json` exists and is valid JSON.

**Skills not discovered?**
- Ensure `.hermes/skills/aidlc/SKILL.md` exists.
- Run `/aidlc --doctor` to verify skill discovery.

**Model not respected?**
- Hermes uses the session model for all agents. Configure your model in Hermes settings, not in AI-DLC config.
- AI-DLC model policy is recorded for teammates on other tools but doesn't affect Hermes.