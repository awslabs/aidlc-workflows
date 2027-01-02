---
target: observability-setup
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
  - anchor: after-step:2
    order: 100
---

## fragment: after-step:2

### Step (launchdarkly): Observe the LaunchDarkly release and the model calls

When `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md`
or `<record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design.md`
exists, add to the artifacts of Step 3:

- **Guardrail metrics.** For each metric in the strategy's `## Record`, check
  with the LaunchDarkly MCP server's `get-metric-events` (`projectKey`,
  `query` set to the event key, `environmentKey`) that LaunchDarkly receives
  its event from the deployed code. A guarded release whose metrics receive
  no events can roll back for lack of data or catch nothing: say which.
- **Flag-aware signals.** Where the stack allows it, add the flag key and
  served variation to the logs, traces, or metric dimensions of the code each
  flag guards, so a regression in dashboards and alarms can be tied to a
  release.
- **Model calls.** For each AgentControl config, say where its numbers are:
  the config's Monitoring tab in LaunchDarkly (generations, errors, latency,
  tokens, cost, feedback, judge scores). Add an alarm on the application's
  own count of fallbacks, which LaunchDarkly does not record, and on model
  call errors.

When the LaunchDarkly MCP server is not available in this tool, list the
event keys to check in `dashboards.md` and go on.
