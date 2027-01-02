// harness/hermes/onboarding.fills.ts — Hermes Agent's onboarding-doc fills.
// The packager concatenates onboarding-harness.md, filled here, then neutral
// onboarding in dist/hermes/AGENTS.md. Hermes auto-reads it.

import type { OnboardingFills } from "../../scripts/onboarding.ts";

const fills: OnboardingFills = {
  invoke: "/aidlc",
  slots: {
    frontmatter: "",
    title_block: `# AI-DLC

Your project's name, notes and rules go in \`aidlc/spaces/default/memory/project.md\`. Every AI tool in this project reads it.

This project uses AI-DLC (AI-Driven Development Life Cycle) for structured development, running on the **Hermes Agent harness**. The workspace shell ships in \`.hermes/\`; describe what you want to build and it sets up the workflow for you. Run \`/aidlc\` followed by a scope or project description to begin. Run \`/aidlc --doctor\` to validate your setup, \`/aidlc --version\` to print the framework version, \`/aidlc --stage <slug>\` to jump to a specific stage, \`/aidlc --phase <name>\` to jump to a phase, \`/aidlc --depth <level>\` to override depth, \`/aidlc --test-strategy <level>\` to override test volume. Run \`/aidlc compose "<task>"\` to get a plan tailored to that task (works up front, from a scan report via \`--report <path>\`, and mid-workflow to re-shape the pending stages - every proposal stops at an approve/edit/reject gate).`,

    prereq_bullets: `- **Hermes Agent CLI ≥ 0.1.0**: the hook surface this install relies on (lifecycle hooks registered via \`.hermes/hooks/aidlc-hermes-hooks.json\`, skill discovery at \`.hermes/skills/\`, agent discovery at \`.hermes/agents/\`) are current-line features. Check with \`hermes --version\`.
- **bun**: Required for the CLI tools and hook scripts (tracking progress, writing the decision log, deciding what runs next). Install via \`curl -fsSL https://bun.sh/install | bash\`. \`bun\` must be on your PATH for the shells Hermes spawns.
- **Model/provider**: no model is pinned anywhere in this install — agents inherit the session model. Configure your model in Hermes settings (Ollama, OpenAI-compatible, etc.); AI-DLC records model/effort policy for teammates on other tools but doesn't change the model in Hermes.`,

    prereq_bullets_tail: "",

    hook_permissions_note: `- **Hook permissions**: All hooks are TypeScript (\`.ts\`) and run via \`bun\`. No executable bits required — works identically on macOS, Linux, and native Windows PowerShell.`,

    agents_note: `On Hermes the expert roles are native subagents (\`.hermes/agents/aidlc-<role>-agent.md\`); the \`/aidlc\` session takes on those roles itself for most stages and hands work off to them for the delegated stages. They carry no \`model:\` pin — agents always inherit the session model.`,

    structure_extra: "",

    sections_before_resumption: `## What's different on this harness

This is the same AI-DLC core that ships to every harness: the same ordered steps, the same approval gates, and the same written record of what was decided, rendered onto Hermes Agent. On Hermes:

- **Skills discovered at \`.hermes/skills/\`**: Hermes natively discovers skills from this directory. All AI-DLC skills (orchestrator, per-stage runners, scope runners, session skills) are installed there.
- **Agents as native Hermes subagents**: Personas ship as \`.hermes/agents/aidlc-*-agent.md\`; Hermes's task tool targets them by name. Worker agents do NOT get the task tool and cannot delegate (no nested delegation).
- **Hook adapter at \`.hermes/hooks/aidlc-hermes-adapter.ts\`**: The adapter normalizes Hermes hook payloads to the core hook contract and forwards them. Hooks are registered via \`.hermes/hooks/aidlc-hermes-hooks.json\`.
- **Questions render as numbered prose options**: Hermes doesn't have a native picker tool; questions are rendered as numbered options with an "Other" choice.
- **Model selection via session**: Hermes runs every agent on the session's model. AI-DLC records model/effort policy for teammates on other tools, but it doesn't change the model in Hermes.
- **No statusline**; use \`/aidlc --status\` and the progress lines at gates.
- **Headless caveat**: under \`hermes run\` the session-idle enforcement nudge is advisory only; the forwarding loop is the only discipline. Never end a turn mid-workflow without either a gate question or a completed \`report\`.`,

    sections_after_resumption: `## Method include (do not remove)

Hermes expands \`@\`-imports in this file; these lines pull the
active space's method layers into ambient context (the native include: they read
AI-DLC's git-ignored copy of the active space's \`aidlc/spaces/<space>/memory/\`,
which the engine refreshes at session start and on \`/aidlc space <name>\`):

@aidlc/.aidlc-engine/active-memory/org.md
@aidlc/.aidlc-engine/active-memory/team.md
@aidlc/.aidlc-engine/active-memory/project.md
@aidlc/.aidlc-engine/active-memory/phases/ideation.md
@aidlc/.aidlc-engine/active-memory/phases/inception.md
@aidlc/.aidlc-engine/active-memory/phases/construction.md
@aidlc/.aidlc-engine/active-memory/phases/operation.md
`,
  },
};

export default fills;