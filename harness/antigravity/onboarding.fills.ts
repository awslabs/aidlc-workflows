// harness/antigravity/onboarding.fills.ts — Antigravity's onboarding-doc fills.
// Neutral root AGENTS.md is shared byte-identically with Codex, Cursor, Kiro,
// Kiro IDE, and opencode; this native setup renders into .aidlc/onboarding.md
// and emit.ts copies it into .agents/rules/aidlc-onboarding.md.

import type { OnboardingFills } from "../../scripts/onboarding.ts";

const fills: OnboardingFills = {
  invoke: "/aidlc",
  slots: {
    title_block: `# AI-DLC (Antigravity setup)

Your project's name, notes and rules go in \`aidlc/spaces/default/memory/project.md\`. Every AI tool in this project reads it.

This project uses AI-DLC (AI-Driven Development Life Cycle) on the **Antigravity harness**. The engine tree ships in \`.aidlc/\`, and Antigravity-discovered skills, rules, and hooks live in \`.agents/\`. Run \`/aidlc\` followed by a scope or description to begin, \`/aidlc --doctor\` to validate your setup, \`/aidlc --version\` to print the framework version, \`/aidlc --stage <slug>\` to jump to a stage, \`/aidlc --phase <name>\` to jump to a phase, \`/aidlc --depth <level>\` to override depth, \`/aidlc --test-strategy <level>\` to override test volume, or \`/aidlc compose "<task>"\` to propose a tailored plan.`,

    prereq_bullets: `- **Antigravity (\`agy\` CLI or IDE)**: relies on \`.agents/skills/\` discovery and lifecycle hooks in \`.agents/hooks.json\` (\`SessionStart\`, \`PreInvocation\`, \`PreToolUse\`, \`PostToolUse\`, \`Stop\`). Check the CLI with \`agy --version\`.
- **bun**: Required for the copy-channel CLI tools and hook adapter (native release installs run through \`aidlc\` instead). Install via \`brew install bun\` or \`curl -fsSL https://bun.sh/install | bash\`.
- **Model/provider**: no model is pinned anywhere in this install — agents inherit the model chosen in your Antigravity session (or \`agy --model\` / \`--effort\`).`,

    prereq_bullets_tail: "",

    agents_note: `On Antigravity, the 14 expert personas live in \`.aidlc/agents/aidlc-<role>-agent.md\` (Antigravity does not scan a project \`.agents/agents/\` folder). The \`/aidlc\` session adopts those personas inline or passes their domain guidance into \`invoke_subagent\` briefs.`,

    structure_extra: "",

    sections_before_resumption: `## What's different on this harness

This is the same AI-DLC core that ships to every harness, rendered onto Antigravity:

- **Skills and rules live in \`.agents/\`**: the orchestrator, generated runners, and session skills emit to \`.agents/skills/\`, hook wiring emits to \`.agents/hooks.json\`, and native onboarding mirrors to \`.agents/rules/aidlc-onboarding.md\`. The root \`AGENTS.md\` stays neutral and byte-identical to other harnesses.
- **Lifecycle hooks ride \`.aidlc/hooks/aidlc-antigravity-adapter.ts\`**: Antigravity delivers camelCase protojson payloads and runs hooks from \`.agents/\`, so every entry runs \`cd ..\` before calling the adapter. \`PreToolUse\` blocks via exit \`0\` + \`{"decision":"deny","reason":"..."}\`, \`Stop\` continues via \`{"decision":"continue","reason":"..."}\` (respecting \`continuationActive\`), and \`PreInvocation\` (\`invocationNum === 0\`) records \`HUMAN_TURN\` from \`lastUserInput\` because Antigravity has no \`UserPromptSubmit\` event.
- **No \`PostToolUse\` stdout or \`SubagentStart\`/\`SubagentStop\` events**: subagent attribution is tracked via a local ledger keyed on \`invoke_subagent\` \`PreToolUse\`/\`PostToolUse\`. With ambiguous in-flight state, the adapter fails open to the prose reviewer-scope bound.
- **Questions render as numbered prose** while a workflow is \`Status: Running\`, because \`ask_question\` picker results return as tool results rather than user messages; the guard denies \`ask_question\` during an active workflow so human-turn provenance stays intact.
- **No statusline**: use \`/aidlc --status\` and the progress lines at gates.
- **Construction swarm runs as subagent fan-out only** (\`AIDLC_USE_SWARM=1\` is a loud no-op).
- **MCP servers**: none ship; configure your own in \`mcp_config.json\`.
- A workflow's \`aidlc/\` workspace tree is harness-neutral and shared with other harnesses via \`{{INVOKE}} config --harness <name>\`.

The Antigravity guide is https://awslabs.github.io/aidlc-workflows/guide/harnesses/antigravity/.
`,

    sections_after_resumption: "",
  },
};

export default fills;
