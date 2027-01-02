---
id: launchdarkly-plan-check
kind: deterministic
command: bun {{HARNESS_DIR}}/tools/aidlc-sensor-launchdarkly-plan-check.ts
default_severity: advisory
description: Checks the LaunchDarkly release strategy, AgentControl design and flag test matrix records (launchdarkly plugin, advisory)
category: document-shape
fire_on: gate
matches: "**/{aidlc-docs,intents}/**"
input_schema:
  output_path: string
  stage_slug: string
output_schema:
  pass: boolean
  findings: string[]
  findings_count: integer
timeout_seconds: 10
---

# launchdarkly-plan-check sensor (launchdarkly)

ADVISORY. Reads the one `json` block under `## Record` in three launchdarkly
plugin artifacts and reports what would go wrong in LaunchDarkly or in the
tests:

- `launchdarkly-release-strategy.md`: flag and environment keys LaunchDarkly
  accepts, no duplicate flag, a fallback of the flag's own type, a cleanup
  condition on every temporary flag, and release environments whose intent
  and trigger agree: a held environment has no trigger that would start it, a
  dated start waits for a person, and the first environment is not a
  promotion.
- `launchdarkly-agentcontrol-design.md`: config keys, a known mode, at least
  one variation, each with a provider and a model, a fallback for every
  config, judges with a sampling rate, and a rollout that names its
  variations.
- `launchdarkly-flag-test-matrix.md`: every flag tested on, off and on its
  fallback, every config tested on its served and fallback paths, each with
  the tests that cover it. When the release strategy and AgentControl design
  of the same work are on disk, every flag and config they plan is in the
  matrix, and the matrix names none they do not plan.

Any other file passes through as a clean result. The worker exits 0 whatever
it finds; it exits 1 only when it is called without `--output-path`.

## Advisory note

A finding is reported before the gate so the agent can fix its own record; it
never blocks the gate.
