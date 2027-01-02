---
target: build-and-test
plugin: launchdarkly
adds:
  produces:
    - launchdarkly-flag-test-matrix
  consumes:
    - artifact: launchdarkly-release-strategy
      required: false
    - artifact: launchdarkly-agentcontrol-design
      required: false
  sensors:
    - launchdarkly-plan-check
  scopes:
    - launchdarkly-release
fragments:
  - anchor: after-step:9
    order: 100
  - anchor: in:Sensors
    order: 100
---

## fragment: after-step:9

### Step (launchdarkly): Test every flag and AgentControl config on each path

Read the `## Record` of `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md`
and of `<record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design.md`
(each if produced), and each unit's `## LaunchDarkly Wiring` section in its
`code-summary.md`. Run, and add where a unit left one out, the tests that
prove each path:

- **Each flag**: with the flag on and with it off (the SDK's test data source
  or the code's flag mock), and with LaunchDarkly unreachable (the SDK
  offline or uninitialized), which must run the fallback.
- **Each config**: served (a fake LaunchDarkly client and a handler with a
  fixed answer, so no model provider is called) and on its fallback (the
  config disabled or no SDK key).

No test calls LaunchDarkly or a model provider. Write
`<record>/construction/build-and-test/launchdarkly-flag-test-matrix.md`. When
the active space has the template `memory/templates/launchdarkly-flag-test-matrix.md`,
fill its sections: `## Flags`, `## AgentControl Configs`, and `## Record`, the
one fenced `json` block in the file:

```json
{
  "schema_version": 1,
  "flags": [
    { "key": "new-checkout-flow", "on": "pass", "off": "pass", "fallback": "pass", "tests": ["checkout.test.ts: one-page checkout when the flag is on"] }
  ],
  "configs": [
    { "key": "ticket-summary", "served": "pass", "fallback": "pass", "tests": ["test_summary.py::test_served_config"] }
  ]
}
```

Each result is `pass`, `fail`, or `not-run`; mark `pass` only for a path whose
tests ran and passed. When neither plan exists or both plan nothing, write
"None planned" under `## Flags` and `## AgentControl Configs` and empty lists
in the record. A failing or untested path is a finding at this stage's gate,
like any failing test.

## fragment: in:Sensors

The launchdarkly plugin adds the advisory `launchdarkly-plan-check` sensor
here. It reads `launchdarkly-flag-test-matrix.md` and reports any flag or
config path that is not `pass`, any test-less entry, and any flag or config
the release strategy or AgentControl design plans that the matrix leaves out.
Fix what it reports before the gate.
