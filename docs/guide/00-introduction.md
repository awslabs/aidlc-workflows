# Introduction

> Part of the [AI-DLC documentation](../README.md) · **User Guide** · [Harness Engineer Guide](../harness-engineering/00-overview.md) · [Developer Reference](../reference/00-overview.md)

## What is AI-DLC?

AI-DLC (AI-Driven Development Life Cycle) is a methodology for structuring AI-assisted software development into repeatable, traceable phases. It originated from the [AWS AI-DLC methodology](https://aws.amazon.com/blogs/devops/ai-driven-development-life-cycle/). This repository implements it natively from one harness-neutral core, so it runs inside the CLI harness you already use — today Claude Code, Kiro CLI, Kiro IDE, Codex CLI, Cursor, opencode, or GitHub Copilot. This guide is harness-neutral; where a detail differs by harness, it says so and points you to your harness's chapter (see [Running on other harnesses](harnesses/README.md)). Examples are shown in Claude Code unless noted.

You invoke it with a single command:

```
/aidlc Build a REST API for inventory management
```

AI-DLC then guides you through a structured workflow — from capturing your intent, through requirements, design, implementation, testing, and deployment — while keeping you in control at every decision point.

## Philosophy: Small Mob, Broad Agents

Rather than dozens of narrow specialists (an approach that recreates waterfall handoff chains), AI-DLC uses **11 broadly capable agents** that each participate across multiple stages and phases. Each agent carries context across stages, eliminating handoffs and reducing coordination overhead.

This mirrors how effective human teams work: a mob of 3-5 people covers an entire feature, each bringing broad skills rather than a single narrow specialty.

## How the Orchestrator Works

At its core, AI-DLC runs a simple loop. A deterministic **engine** decides what happens next; the **conductor** (the `/aidlc` session, `SKILL.md`) carries it out, then asks the engine for the next move. Across that loop the framework:

1. **Reads stage files** — 34 stage definitions across 5 phases, each specifying inputs, steps, outputs, and the lead agent
2. **Loads agent personas** — Activates domain-expert perspectives (architect, developer, product manager, etc.) with specialized knowledge
3. **Manages state and audit** — Tracks progress in `aidlc-state.md` and logs every decision to the intent's `audit/` shards for traceability
4. **Delegates across stage topologies** — For focused autonomous work and multi-agent collaboration, dispatches subagents as a hub-and-spoke, pipeline, or mob
5. **Presents approval gates**: after each stage from Ideation on, you review and approve before the workflow advances (in Construction you can choose to let routine checkpoints pass without stopping)

The engine owns the routing (which stage is next, which scope, when to stop); the conductor owns execution quality (running the stage well, asking good questions, surfacing decisions to you). Most stages run **inline**: the conductor adopts the agent's perspective and works directly with you in conversation. Four stages use dispatched topologies: Practices Discovery and Code Generation run as `subagent` hubs, Reverse Engineering as a `pipeline`, and User Stories as a `mob`. The complete topology is 30 inline / 2 subagent / 1 pipeline / 1 mob. Their support agents take part when collaborators are on (only `enterprise` turns them on by default); otherwise each of these stages runs its lead agent alone, and Reverse Engineering's pipeline is one link instead of two. For the full architecture, see the Developer Reference's [Engine and Skill System](../reference/17-skill-system.md).

## Lifecycle at a Glance

Scope selects which of the 33 stages run, and the workflow moves through them in
phase order. Each included stage from Ideation on ends at a human approval gate;
AI-DLC's reviewer agents check artifacts before that gate, and automated
verification gates check traceability at the phase boundaries.

```mermaid
flowchart LR
    subgraph IDEATION["Ideation"]
        I["Intent, scope, and approach"] --> IG{{"Human approval gate"}}
        IR["Product lead review"] -.-> IG
    end

    subgraph INCEPTION["Inception"]
        N["Requirements, user stories, design, and delivery plan"] --> NG{{"Human approval gate per stage"}}
        NR["Product lead and architecture reviews"] -.-> NG
    end

    subgraph CONSTRUCTION["Construction"]
        C["Per Unit: design stages and Code Generation"] --> CG{{"Plan Approval and Unit checkpoint"}}
        CR["Architecture review (adversarial)"] -.-> CG
        CA["Build and Test across all Units"] --> CAG{{"Human approval gate"}}
    end

    subgraph OPERATION["Operation"]
        O["Deploy, observe, and optimize"] --> OG{{"Human approval gate per stage"}}
    end

    IG -->|"Verification Gate 1"| N
    NG -->|"Verification Gate 2"| C
    CAG -->|"Verification Gate 3"| O
    OG -.->|"Feedback loop"| I
```

Reviewers are advisory for Ideation and Inception artifacts: their findings are
shown at the approval gate for you to triage. In Construction they are
adversarial: the builder addresses a NOT-READY review before the gate, up to the
reviewer iteration limit. The human always makes the approval decision. In
Construction, a Unit checkpoint runs the approved verification command, and
solo workflows can choose **Continue automatically** for routine checkpoints
while Plan Approval and failures that need a decision still stop for you.

## Who This Guide Is For

This guide is for anyone **using** AI-DLC to build software:

- **New users** — Start with [Getting Started](01-getting-started.md), then the [guided Onboarding walkthrough](onboarding.md), [Workflow Profiles](workflow-profiles.md), [Your First Workflow](02-your-first-workflow.md), and [Spaces and Intents](03-spaces-and-intents.md)
- **Regular users** — Reference [CLI Commands](12-cli-commands.md), [Scopes, Depth, and Test Strategy](05-scopes-and-depth.md), and [Troubleshooting](15-troubleshooting.md)
- **Team leads** — See [Knowledge](08-knowledge.md) and [Rules and the Learning Loop](09-rules-and-the-learning-loop.md) for customizing AI-DLC to your team's standards

To reshape *how* AI-DLC behaves — add a stage or an agent, define a scope, author rules and sensors, or add team knowledge (all configuration, no code) — see the [Harness Engineer Guide](../harness-engineering/00-overview.md). For changing the AI-DLC codebase itself, see the [Developer Reference](../reference/00-overview.md).

## Key Numbers

| Metric | Value |
|--------|-------|
| Phases | 5 (Initialization, Ideation, Inception, Construction, Operation) |
| Stages | 34 |
| Agents | 15 total: 11 domain experts, 3 reviewers, and the composer |
| Scopes | 11 (enterprise through express, plus workshop) + a plan the agent proposes from your words |
| Depth levels | 3 (Minimal, Standard, Comprehensive) |
| Test strategy levels | 3 (Minimal, Standard, Comprehensive) |
| Audit event types | 145 |

## Guide Map

| Chapter | What You'll Learn |
|---------|------------------|
| [Getting Started](01-getting-started.md) | Prerequisites, installation, first health check |
| [Onboarding: A Guided First Week](onboarding.md) | The mental model plus a five-run path for first-time teams |
| [Workflow Profiles](workflow-profiles.md) | Classic, Express, and the other workflow choices explained |
| [Your First Workflow](02-your-first-workflow.md) | Annotated walkthrough of a complete run |
| [Writing a Vision Document](writing-inputs/vision-document-guide.md) and [a Technical Environment Document](writing-inputs/technical-environment-guide.md) | The two notes to write before a bigger piece of work or a workshop |
| [Spaces and Intents](03-spaces-and-intents.md) | The workspace layout: running many pieces of work across spaces and intents |
| [Phases and Stages](04-phases-and-stages.md) | The 5 phases and 34 stages explained |
| [Scopes, Depth, and Test Strategy](05-scopes-and-depth.md) | How to choose and override scope/depth/test strategy |
| [Interactive Composer](05-1-interactive-composer.md) | Generate the `/aidlc` command that starts a piece of work, for any scope, settings and stages |
| [Agents](06-agents.md) | The 15-agent roster: 11 domain experts, 3 reviewers, and the composer |
| [Agent deep dives](agents/README.md) | Per-agent reference pages: responsibilities, stages, knowledge |
| [Interaction Modes](07-interaction-modes.md) | Guide Me / Edit File / Chat and approval gates |
| [Knowledge](08-knowledge.md) | Adding company standards and cataloguing team documents |
| [Rules and the Learning Loop](09-rules-and-the-learning-loop.md) | Self-learning behavioral rules |
| [State and Audit](10-state-and-audit.md) | How progress and decisions are tracked |
| [Session Management](11-session-management.md) | Resume, redo, jump, recovery, and session reporting skills |
| [CLI Commands](12-cli-commands.md) | Complete flag reference with examples |
| [Customization](13-customization.md) | Settings, scope config, agent tuning |
| [Artifacts Reference](14-artifacts-reference.md) | The per-intent record dir (`aidlc/spaces/<space>/intents/<YYMMDD>-<label>/`) explained |
| [Troubleshooting](15-troubleshooting.md) | Symptom-based problem solving |
| [Worked Examples](16-worked-examples.md) | Full bugfix and feature walkthroughs |
| [Skills and Runner Commands](17-skills.md) | The `/aidlc-*` stage- and scope-runner commands and the author-your-own-runner path |
| [Install and Lifecycle](18-install-and-lifecycle.md) | Native install, init, upgrades, rollback, pins, offline packages, uninstall, and removing AI-DLC from a project |
| [Working as a Team](team-collaboration.md) | Roles per phase, async handoffs with git, and where team rules live |
| [Multi-Team Construction and Workshop Mode](workshop-mode.md) | Claim, build, pinned merge-back, release, and workshop flow for clone and sibling-worktree teams |
| [Running on other harnesses](harnesses/README.md) | Install and run on Kiro CLI, Kiro IDE, Codex CLI, Cursor, opencode, or GitHub Copilot, and what differs per harness |
| [Glossary](glossary.md) | All terminology defined |
