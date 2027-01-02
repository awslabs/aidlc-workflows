---
target: incident-response
plugin: launchdarkly
adds:
  consumes:
    - artifact: launchdarkly-setup-record
      required: false
fragments:
  - anchor: after-step:2
    order: 100
---

## fragment: after-step:2

### Step (launchdarkly): LaunchDarkly kill switches in the runbooks

When `<record>/construction/launchdarkly-setup/launchdarkly-setup-record.md`
exists, add a `## LaunchDarkly Kill Switches` section to `runbooks.md` from
its `## Kill Switches` section. For each flag and AgentControl config, per
environment, give the fastest safe action and how to confirm it worked:

- **A guarded rollout in progress**: stop it with `outcome: "rollBack"`, which
  serves the control variation (the flag's Release tab, or the LaunchDarkly
  MCP server's `stop-guarded-rollout`).
- **A released flag**: turn its targeting off, which serves the off variation,
  the same value as the code's fallback (the flag's targeting page, or
  `toggle-flag` with `on: false`).
- **An AgentControl config**: point the default back at the baseline
  variation, or turn the config's targeting off so the code runs its fallback
  (`update-agent-config` with `resource: "targeting"`).

Name who on the team may do it, and that in an environment that requires
approval the change becomes an approval request a reviewer approves in
LaunchDarkly. Link each kill switch to the alarm that should trigger it.
