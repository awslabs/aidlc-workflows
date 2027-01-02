---
target: code-generation
plugin: launchdarkly
adds:
  consumes:
    - artifact: launchdarkly-release-strategy
      required: false
    - artifact: launchdarkly-agentcontrol-design
      required: false
  scopes:
    - launchdarkly-release
fragments:
  - anchor: after-step:1
    order: 100
  - anchor: before-step:3
    order: 100
  - anchor: after-step:4
    order: 100
---

## fragment: after-step:1

### Step (launchdarkly): Read this unit's flags and AgentControl configs

When `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md`
or `<record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design.md`
exists, read its `## Record`. List what this unit must wire (for zero-Unit
work, everything they list):

- Each flag whose `units` include this unit: key, kind, fallback, context
  kind, whether a browser or mobile SDK evaluates it, and what it guards.
- Each metric the strategy marks `planned` for those flags: its event key.
- Each AgentControl config whose `units` include this unit: key, mode, the
  baseline variation, the fallback, template variables, tools, content
  capture, and the AI SDK packages.

Put the list in the Step 4 delegation prompt beside the unit's design
artifacts, with the instruction to follow `launchdarkly-sdk-wiring.md` in the
developer agent's knowledge. When neither file exists, or neither names this
unit, there is nothing to wire: go on.

## fragment: before-step:3

### Step (launchdarkly): Put the LaunchDarkly wiring in the plan

When Step 1 listed flags or configs for this unit, the plan names the steps
that wire them, so the person sees them at Plan Approval:

- The LaunchDarkly SDK or AI SDK the unit adds, when the code has none, with
  where it is initialized and that its SDK key comes from configuration.
- Each flag evaluation: the file and function, the key, the fallback, and the
  old path it keeps.
- Each config call: the file and function, the config key, and the fallback
  function.
- Each planned metric event the code sends.
- The tests: each flag with the flag on, off, and on its fallback; each
  config served and on its fallback.

## fragment: after-step:4

### Step (launchdarkly): Check the LaunchDarkly wiring

When Step 1 listed flags or configs for this unit, check the developer's work
before Step 5, in the files this unit changed:

- Each flag is evaluated with its exact key and the strategy's fallback, and
  the off path runs no new code.
- Each config is called through the AI SDK with its fallback, and no prompt,
  instruction, or model the design moved to AgentControl is left hard-coded
  outside the fallback.
- No SDK key or API token is in the code or the tests.
- The tests in the plan exist.

When something is missing, have the developer agent add it as the plan says
before Step 5. In Step 5, add a `## LaunchDarkly Wiring` section to
`code-summary.md`: per flag and config, the file and function that use it,
the fallback, and the tests that cover each path.
