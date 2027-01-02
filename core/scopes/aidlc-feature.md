---
name: feature
depth: Standard
keywords: []
description: Full lifecycle for new features, practical depth
skeleton: on
runner: true
guard_policy: off
sensors: on
learnings: on
summary_confirmation: on
plan_approval: on
collaborators: off
---

# feature scope

The full-lifecycle scope for new feature work at practical depth. Like
`enterprise`, it runs every core stage in the graph, but the stage bodies apply
Standard rather than Comprehensive depth — lighter ceremony, the same
end-to-end coverage from ideation through operation.

Guard Policy defaults to off: changed inputs are recorded and announced, the run continues, and plan approval, review freeze, state transition, and reviewer read scope are lowered for undirected work. Human presence stays up.

## Why every stage

A new feature still needs the full arc: understand the problem
(ideation), design it (inception), build and test it (construction), and
operate it (operation). `feature` keeps all of those so nothing silently
drops. It differs from `enterprise` in its defaults for depth (Standard
here, Comprehensive there), Guard Policy (off here, strict there) and
collaborators (off here, on there), not in which core stages run.

## Membership

`feature` marks all 34 stages EXECUTE. It remains the implicit freeform fallback
and is also available through `--scope feature` and the `/aidlc-feature` runner.
There are no keyword triggers of its own.
