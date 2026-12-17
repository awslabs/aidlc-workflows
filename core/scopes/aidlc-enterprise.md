---
name: enterprise
depth: Comprehensive
keywords: []
description: Regulated enterprise feature, full audit trail
skeleton: on
guard_policy: strict
sensors: on
learnings: on
summary_confirmation: on
plan_approval: on
collaborators: on
---

# enterprise scope

Comprehensive depth for regulated work that needs the full audit trail.
Every stage in the graph executes — no shortcuts. Ideation, inception,
construction, and operation all run end to end, so the artifact chain
(intent through deployment and feedback) is complete and traceable.

Guard Policy defaults to strict: changed inputs reopen approval and no fences are lowered, because the audit trail is the point of this scope.

## Why every stage

Enterprise work carries compliance, security-review, and sign-off
obligations that scopes such as `mvp`, `poc` and `bugfix`, which skip
stages, are willing to trade away for speed. Here the cost of an undocumented decision
is higher than the cost of running the stage, so the scope keeps the whole
spine: market-research and team-formation up front, the full design pass,
and the operation stages (observability, incident-response,
performance-validation) on the back end.

## Membership

`enterprise` marks all 33 core stages EXECUTE, as `feature` does; the two
differ in their defaults for depth (Comprehensive here, Standard there),
Guard Policy (strict here, off there) and collaborators (on here, off
there), not in which of those stages run. It is the
reference column for the EXECUTE/SKIP grid — every other
scope is a subset of this one. There are no keyword triggers; the scope is
chosen deliberately, not inferred from a description.
