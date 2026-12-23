// harness/devin/onboarding.fills.ts — Devin CLI's onboarding-doc fills.
// Rendered with core/templates/onboarding-harness.md by scripts/onboarding.ts
// into dist/devin/.devin/rules/aidlc-onboarding.md; the neutral
// core/templates/onboarding.md lands separately as dist/devin/AGENTS.md.
// {{HARNESS_DIR}} stays for the packager transform.

import type { OnboardingFills } from "../../scripts/onboarding.ts";

const fills: OnboardingFills = {
  invoke: "/aidlc",
  slots: {
    // `.devin/rules/*.md` files are user-invoked by default; `always_on` makes
    // Devin load this onboarding into every session's context.
    frontmatter: "---\ndescription: AI-DLC onboarding for Devin CLI\ntrigger: always_on\n---",

    title_block: `# AI-DLC on Devin CLI

For a build or change request, read \`{{HARNESS_DIR}}/skills/aidlc/SKILL.md\` and enter its workflow before doing the work, even without \`/aidlc\`. Preserve explicit \`/aidlc\` arguments. Questions alone do not start runs.

Ask in the person's language; preserve meaning and Plan Approval labels. Follow wait or stop directions. Name work artifacts and settings, not instruction files unless asked.`,

    prereq_bullets: `- **Runtime**: Keep \`aidlc\` and its runtime available.
- **Model & environment:** Set model, environment, and effort in user config. With \`model: inherit\`, shipped subagents use the session's model and effort. Otherwise the organization's **Default subagent model** applies (**None** disables subagents). Pin with \`aidlc config models --agent <name> --model <id>\` using \`devin models list\`. Doctor checks model pins, but does not inspect the effective organization setting/model.
- **Optional MCP:** All five MCP servers are disabled by default. Check prerequisites, then enable selected entries with \`disabled: false\`. Context7 reads \`\${env:CONTEXT7_API_KEY}\`; use gitignored \`.devin/mcp_config.local.json\` locally; never commit credentials. AWS requires \`uvx\`, Python, and AWS credentials and permissions. Enabled tools are subject to their \`allowed-tools\` lists and host permissions. MCP tool calls are not blanket-pre-approved.`,

    prereq_bullets_tail: `- **Settings:** Framework shell grants cover the \`aidlc.ts engine\` prefix, the dispatcher's listed read-only commands, and each approved \`.devin/tools/\` script, in both \`bun\` and \`bun run\` spellings. By default, compatibility imports from other tools are off except standard \`AGENTS.md\` and Windsurf (for rules on older builds). Hooks are not a general destructive-command security boundary.`,

    hook_permissions_note: `List hooks: **Open customizations** in Devin Desktop, \`/hooks\` in Devin CLI. Approve if asked. Doctor checks SessionStart, not approval.`,

    agents_note: `Load profiles with \`run_subagent\`. Shipped profiles use a Devin-native \`allowed-tools\` list without \`run_subagent\`, \`read_subagent\`, or \`skill\`; the parent conductor owns delegation. The list controls tool availability, not permissions.`,

    structure_extra: `- **No custom statusline**: Run \`/aidlc --status\` for phase, stage, progress, and optional local-session usage.
- **Team repositories:** Share \`aidlc/repos.json\`; keep personal checkout paths in the ignored \`aidlc/repos.local.json\`.`,

    guide_pointer: "",

    sections_before_resumption: "",

    sections_after_resumption: "",

    gitignore_extra: `- \`.devin/config.local.json\`
- \`aidlc/.aidlc-engine/\` (local runtime records)
- \`.devin/mcp_config.local.json\`
- \`.devin/.aidlc-session-start.local.json\`
- \`AGENTS.local.md\``,
  },
};

export default fills;
