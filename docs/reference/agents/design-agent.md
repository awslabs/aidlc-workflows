# aidlc-design-agent -- Technical Reference

## Identity

| Field | Value |
|-------|-------|
| Name | aidlc-design-agent |
| Tier | **judgment** |
| Claude Code Tools | Inherits the full session toolset, MCP tools included (no `tools:` allowlist); expected to use Read, Edit, Write, Glob, Grep, WebSearch, AskUserQuestion |
| Disallowed Claude Code Tools | Task |

---

## Stage Ownership

### Lead Stages

| Stage | Name | What This Agent Does |
|-------|------|----------------------|
| rough-mockups | Rough Mockups and Concept Visualization | Creates low-fidelity wireframes, concept sketches, and initial information architecture during Ideation |
| refined-mockups | Refined Mockups and UX Design | Evolves wireframes into mid-to-high fidelity mockups with interaction specs, responsive design, and accessibility annotations, drawing on onboarded company documents and the existing UI, plus an HTML preview of each decided screen in its states |

### Support Stages

This agent takes part in these stages only when collaborators are on (the `collaborators` setting, shipped on only for `enterprise`; `/aidlc --collaborators on` turns it on for one piece of work). With collaborators off, each of them runs with its lead agent alone.

| Stage | Name | What This Agent Contributes |
|-------|------|-----------------------------|
| user-stories | User Stories | Enriches stories with interaction details and UX acceptance criteria |
| domain-design | Domain Design | Contributes UI component specifications and design system mapping |

---

## Collaboration Patterns

### Receives From

| Source | Artifacts |
|--------|-----------|
| aidlc-product-agent | User stories, personas, intent, user journey context |
| aidlc-architect-agent | Component design constraints, technology limitations affecting UI |

### Hands Off To

| Target | Artifacts |
|--------|-----------|
| aidlc-developer-agent | Interaction specifications for implementation, component specs |
| aidlc-quality-agent | UX acceptance criteria for testing, accessibility requirements |

---

## Knowledge Sources

### Methodology (Tier 1)

Path: `.claude/knowledge/aidlc-design-agent/`

| File | Content |
|------|---------|
| accessibility-wcag.md | WCAG 2.1 AA guidelines and implementation patterns |
| component-spec-template.md | Template for story-keyed and app-wide UX decisions and component specifications (states, props, behaviour) |
| interaction-design-patterns.md | Interaction patterns for navigation, forms, feedback, state transitions |
| ux-guide.md | UX design methodology and principles |
| wireframing-guide.md | Wireframing techniques for low and high fidelity |

### Team (Tier 2)

Path: `aidlc/spaces/<active-space>/knowledge/aidlc-design-agent/` (the space-level knowledge dir; user-managed)

A space-level directory the team creates when it has content (the engine creates the space's `knowledge/` folder empty). Populated by the team with project-specific
design assets such as existing design systems, brand guidelines, typography
rules, or component libraries.

---

## Cross-References

- [Agent Reference Overview](README.md)
- [Agent Guide: aidlc-design-agent](../../guide/agents/design-agent.md)
- [Stage Documentation](../04-stages/)
- Authored source: [`core/agents/aidlc-design-agent.md`](../../../core/agents/aidlc-design-agent.md)
