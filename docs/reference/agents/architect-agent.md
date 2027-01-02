# aidlc-architect-agent -- Technical Reference

## Identity

| Field | Value |
|-------|-------|
| Name | aidlc-architect-agent |
| Tier | **judgment** |
| Claude Code Tools | Inherits the full session toolset, MCP tools included (no `tools:` allowlist); expected to use Read, Edit, Write, Glob, Grep, AskUserQuestion |
| Disallowed Claude Code Tools | Task |

The aidlc-architect-agent is the central design authority, handling the most
architecturally complex reasoning tasks across three phases of the lifecycle.
It carries the `judgment` tier alongside the other seven high-judgment
agents — the three `templated` agents (delivery, pipeline-deploy, operations)
produce dominantly templated planning, CI/CD, and runbook output.

---

## Stage Ownership

### Lead Stages

| Stage | Name | What This Agent Does |
|-------|------|----------------------|
| feasibility | Feasibility and Constraint Analysis | Assesses technical feasibility, identifies integration constraints, produces constraint registers and risk assessments |
| domain-design | Domain Design | Designs system architecture: bounded contexts, component interfaces, architectural style selection, ADRs |
| units-generation | Units Generation | Decomposes domain design into implementable Units of Work with boundaries and the dependency DAG. Economic ordering (what ships first, why) is the delivery-planning stage's decision |
| contract-design | Contract Design | Defines the formal contracts between Units and the public APIs: what data crosses each boundary, in what shape and protocol, the failure behaviour, the integration mechanism, and contract ownership |
| functional-design | Functional Design | Creates detailed domain models, sequence diagrams, API specifications, data models, and state transitions |
| nfr-requirements | NFR Requirements | Enumerates non-functional requirements with measurable targets for performance, security, scalability, reliability, observability |
| nfr-design | NFR Design | Designs technical approaches for NFRs: caching, circuit breakers, resilience, security architecture, observability |

### Support Stages

This agent takes part in these stages only when collaborators are on (the `collaborators` setting, shipped on only for `enterprise`; `/aidlc --collaborators on` turns it on for one piece of work). With collaborators off, each of them runs with its lead agent alone.

| Stage | Name | What This Agent Contributes |
|-------|------|-----------------------------|
| intent-capture | Intent Capture and Framing | Provides technical context and feasibility perspective on the captured intent |
| reverse-engineering | Reverse Engineering (dispatched final pipeline link) | Receives code scan results from aidlc-developer-agent and synthesizes into a coherent architectural model |
| delivery-planning | Delivery Planning | Validates build order against architecture dependencies and component coupling |

---

## Collaboration Patterns

### Receives From

| Source | Artifacts |
|--------|-----------|
| aidlc-product-agent | Requirements, user stories, intent backlog |
| aidlc-developer-agent | Code scan results for reverse engineering synthesis (when collaborators are on) |

### Hands Off To

| Target | Artifacts |
|--------|-----------|
| aidlc-developer-agent | Unit of work specifications, API contracts, design patterns |
| aidlc-quality-agent | Test boundaries, NFR targets for validation |
| aidlc-aws-platform-agent | Infrastructure requirements derived from domain design |

---

## Knowledge Sources

### Methodology (Tier 1)

Path: `.claude/knowledge/aidlc-architect-agent/`

| File | Content |
|------|---------|
| adr-template.md | Architecture Decision Record template and examples |
| architecture-guide.md | Architecture methodology and design process |
| architecture-patterns.md | Architectural style patterns (microservices, modular monolith, event-driven, serverless) |
| ddd-patterns.md | Domain-driven design patterns (bounded contexts, aggregates, entities, value objects) |
| functional-design-guide.md | Functional design methodology |
| nfr-design-guide.md | Non-functional requirements design methodology |
| nfr-design-patterns.md | Technical patterns for NFR implementation (caching, circuit breakers, resilience) |
| nfr-requirements-guide.md | Non-functional requirements methodology |

### Team (Tier 2)

Path: `aidlc/spaces/<active-space>/knowledge/aidlc-architect-agent/` (the space-level knowledge dir; user-managed)

A space-level directory the team creates when it has content (the engine creates the space's `knowledge/` folder empty). Populated by the team with project-specific
architecture context such as existing architecture diagrams, technology radar,
approved patterns, or constraints registers.

---

## Cross-References

- [Agent Reference Overview](README.md)
- [Agent Guide: aidlc-architect-agent](../../guide/agents/architect-agent.md)
- [Stage Documentation](../04-stages/)
- Authored source: [`core/agents/aidlc-architect-agent.md`](../../../core/agents/aidlc-architect-agent.md)
