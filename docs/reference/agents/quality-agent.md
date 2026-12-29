# aidlc-quality-agent -- Technical Reference

## Identity

| Field | Value |
|-------|-------|
| Name | aidlc-quality-agent |
| Tier | **judgment** |
| Claude Code Tools | Inherits the full session toolset, MCP tools included (no `tools:` allowlist); expected to use Read, Edit, Write, Glob, Grep, Bash, AskUserQuestion |
| Disallowed Claude Code Tools | Task |

---

## Stage Ownership

### Lead Stages

| Stage | Name | What This Agent Does |
|-------|------|----------------------|
| build-and-test | Build and Test | Defines test strategy, generates test suites, validates coverage against acceptance criteria, enforces quality gates |
| performance-validation | Performance Validation and Load Testing | Designs and executes load tests, validates NFR targets, identifies bottlenecks, produces capacity planning recommendations |

### Support Stages

This agent takes part in these stages only when collaborators are on (the `collaborators` setting, shipped on only for `enterprise`; `/aidlc --collaborators on` turns it on for one piece of work). With collaborators off, each of them runs with its lead agent alone.

| Stage | Name | What This Agent Contributes |
|-------|------|-----------------------------|
| practices-discovery | Practices Discovery | Mutually blind spoke that records testing posture, coverage floor, and CI block-or-warn behaviour in its contribution file |
| user-stories | User Stories | Testability and acceptance-criteria voice in the mob ensemble; writes its own contribution file |
| nfr-requirements | NFR Requirements | Defines testable quality attribute scenarios and measurable NFR targets |

---

## Collaboration Patterns

### Receives From

| Source | Artifacts |
|--------|-----------|
| aidlc-product-agent | User stories with acceptance criteria for test case derivation |
| aidlc-architect-agent | NFR targets, design testability assessment, test boundaries |
| aidlc-developer-agent | Implemented code for testing |

### Hands Off To

| Target | Artifacts |
|--------|-----------|
| aidlc-pipeline-deploy-agent | Test suite integration into CI/CD, quality gate definitions |
| aidlc-operations-agent | Performance baselines for production monitoring |

---

## Knowledge Sources

### Methodology (Tier 1)

Path: `.claude/knowledge/aidlc-quality-agent/`

| File | Content |
|------|---------|
| nfr-reliability-guide.md | Reliability target-setting (SLA/SLO/SLI, availability, recovery objectives) and observability requirements |
| nfr-validation-methods.md | NFR validation techniques (load testing, performance profiling) |
| test-strategy-patterns.md | Test pyramid patterns, test data strategies, quality gate design |
| testing-guide.md | Testing methodology and test case design principles |

### Team (Tier 2)

Path: `aidlc/spaces/<active-space>/knowledge/aidlc-quality-agent/` (the space-level knowledge dir; user-managed)

A space-level directory the team creates when it has content (the engine creates the space's `knowledge/` folder empty). Populated by the team with project-specific
QA context such as existing test frameworks, coverage targets, performance
baselines, or quality gate thresholds.

---

## Cross-References

- [Agent Reference Overview](README.md)
- [Agent Guide: aidlc-quality-agent](../../guide/agents/quality-agent.md)
- [Stage Documentation](../04-stages/)
- Authored source: [`core/agents/aidlc-quality-agent.md`](../../../core/agents/aidlc-quality-agent.md)
