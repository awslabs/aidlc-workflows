---
target: deployment-execution
plugin: launchdarkly
adds:
  consumes:
    - artifact: launchdarkly-release-strategy
      required: false
    - artifact: launchdarkly-setup-record
      required: false
  scopes:
    - launchdarkly-release
fragments:
  - anchor: after-step:3
    order: 100
---

## fragment: after-step:3

### Step (launchdarkly): Check that the LaunchDarkly release starts

When `<record>/construction/launchdarkly-setup/launchdarkly-setup-record.md`
exists, the deploy shipped flagged code turned off. After each environment's
deploy and smoke tests, check what the release does there, from the setup
record and the release strategy:

- **`webhook`**: the pipeline's deploy signal step ran for this environment
  and its `outcome` was `recorded`. When it was `pending` and the retries ran
  out, or the step did not run, say so; the environment waits until a signal
  is recorded.
- **`flag_eval`**: the release starts once LaunchDarkly sees the deployed code
  evaluate the flag there, which can take up to about an hour.
- **`manual`**: a person starts it on the flag's **Release** tab in
  LaunchDarkly. Say which environment waits and where.
- **`promotion`**: it starts when the environment before it finishes.

For a release AI-DLC recorded, read it with the LaunchDarkly MCP server's
`get-automated-rollout-config` (the `projectKey` and the `config_id` from the
setup record) and note each environment's `status` and
`release_lifecycle_status`. When the server is not available in this tool,
say so in the log and go on: the deploy does not depend on it. For a release
left to Release Autopilot on the pull request, say that it starts once
someone replies `@launchdarkly approve release` there.

Never turn a flag on or change its targeting to make it release: the release
owns the flag. Add a `## LaunchDarkly Release` section to `deployment-log.md`
with each flag's environments and what each is waiting for.
