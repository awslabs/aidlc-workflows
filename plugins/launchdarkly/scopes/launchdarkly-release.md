---
name: launchdarkly-release
plugin: launchdarkly
depth: Standard
keywords:
  - feature flag
  - behind a flag
  - flagged release
  - guarded rollout
  - release autopilot
  - agentcontrol
description: Ship a change in existing code behind a LaunchDarkly flag and release it with Release Autopilot
skeleton: off
existing_code: true
runner: true
guard_policy: off
sensors: on
learnings: on
summary_confirmation: on
plan_approval: on
collaborators: off
---

# launchdarkly-release scope

A lean line for one change to code that already exists: understand the code,
state the requirement, decide its flags and release, build and test it with
both flag paths, create the flags in LaunchDarkly, deploy it turned off, and
follow the release through. It is the Release Autopilot loop (classify, flag,
release, clean up) run as AI-DLC stages.

## Why these stages, why skip those

The change is small enough that Ideation, the Inception design stages, and
the per-Unit design stages add little; the flag and the release plan are the
design decisions that matter. Deployment Pipeline stays so the pipeline can
send LaunchDarkly's deploy signal, and Observability Setup stays so the
metrics that guard the release receive events. Work that needs the full
design arc runs `feature` or `enterprise`, where the launchdarkly stages run
too.

## Membership

Keyword triggers: `feature flag`, `behind a flag`, `flagged release`,
`guarded rollout`, `release autopilot`, `agentcontrol`.

The launchdarkly stages (`launchdarkly-release-strategy`,
`launchdarkly-agentcontrol-design`, `launchdarkly-setup`,
`launchdarkly-release-review`) list this scope in their `scopes:`. The plugin's
contributions add it to the core stages `reverse-engineering`,
`requirements-analysis`, `code-generation`, `build-and-test`,
`deployment-pipeline`, `deployment-execution`, and `observability-setup`.
The initialization stages run as in every scope.
