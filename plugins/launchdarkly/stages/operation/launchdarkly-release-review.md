---
slug: launchdarkly-release-review
number: 4.9
name: LaunchDarkly Release Review
plugin: launchdarkly
phase: operation
execution: CONDITIONAL
condition: Execute after the deploy when LaunchDarkly Setup recorded a flag release or an AgentControl config for this work. Skip when it recorded neither.
lead_agent: launchdarkly-release-agent
support_agents:
  - aidlc-operations-agent
mode: inline
produces:
  - launchdarkly-release-review
consumes:
  - artifact: launchdarkly-setup-record
    required: true
  - artifact: launchdarkly-release-strategy
    required: false
  - artifact: launchdarkly-agentcontrol-design
    required: false
  - artifact: deployment-log
    required: false
requires_stage:
  - deployment-execution
  - launchdarkly-setup
sensors:
  - required-sections
  - upstream-coverage
scopes:
  - enterprise
  - feature
  - workshop
  - launchdarkly-release
ars:
  targets: [ve, r]
  cost: 2
inputs: <record>/construction/launchdarkly-setup/launchdarkly-setup-record.md, <record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md (if produced), <record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design.md (if produced), <record>/operation/deployment-execution/deployment-log.md (if produced), the releases read through the LaunchDarkly MCP server
outputs: launchdarkly-release-review.md (under this stage's record dir, engine-resolved), with its machine-readable record in one json block
---

# LaunchDarkly Release Review

Read where each flag release and AgentControl rollout stands now that the
code is deployed, bring the person the decisions that are theirs (an
environment paused by a regression, a held production start, a candidate
variation ready for more traffic), and plan how each temporary flag leaves the
code. Releases keep running in LaunchDarkly after this stage; it reports and
plans, and changes something only when the person asks.

## Steps

### Step 1: Load Prior Context

Read the setup record from `<record>/construction/launchdarkly-setup/launchdarkly-setup-record.md`,
the release strategy and AgentControl design (if produced), and the
`## LaunchDarkly Release` section of
`<record>/operation/deployment-execution/deployment-log.md` (if produced).
When there is no setup record (LaunchDarkly Setup was skipped), or it lists
no release and no config, run
`{{INVOKE}} engine orchestrate report --stage launchdarkly-release-review --result skipped --reason 'No LaunchDarkly release or config to review'`
and run `next`.

### Step 2: Connect to LaunchDarkly

Run the connection check in your `launchdarkly-mcp.md` knowledge, with the
project key from the setup record.

### Step 3: Read Each Release

For each release AI-DLC recorded:

- `get-automated-rollout-config` with `projectKey` and the `config_id`: the
  release's `status`, and for each environment its `status`,
  `release_lifecycle_status`, `released_at`, and `pause_reason`
  (`guarded_rollback` names the environment whose rollout rolled back).
- For each environment that has started under a guarded plan,
  `get-environment-releases` with `projectKey`, `flagKey`, `environmentKey`,
  and `kind: "guarded"`: `statusReason` (`waiting_regression_detected`,
  `reverted_regression_detected`, or `reverted_insufficient_data`) and the
  regressed metrics in `phases[].metricStatuses`. Too few samples usually
  means the plan's randomization unit is not the context kind the code
  evaluates the flag with.
- `get-flag-status-across-envs` with `projectKey` and `flagKey`.

For a release left to Release Autopilot, read the flag the same way and say
whether a release has started.

For each AgentControl config, `get-agent-configs` with `projectKey`,
`configKey`, and `section: "status"`, then `section: "targeting"` with `env`
for each environment: which variation each environment serves and how much
traffic a candidate has. The config's model numbers (errors, latency, tokens,
cost, feedback, judge scores) are on its Monitoring tab in LaunchDarkly; the
MCP server has no tool for them, so ask the person what it shows when a
decision depends on it.

### Step 4: Bring the Person Their Decisions

Ask only what is theirs, with your recommendation, as structured questions
recorded the way stage-protocol.md section 3 says
(`{{INVOKE}} engine log decision --stage launchdarkly-release-review` before
and `{{INVOKE}} engine log answer --stage launchdarkly-release-review` after):

- **A rollout rolled back by a regression**: keep it rolled back and fix the
  change in new work (recommended), or resume it after a fix from the flag's
  Release tab. Name the metric that regressed.
- **Too few samples**: fix the release plan's randomization unit or the
  code's context, then start that environment again.
- **A held environment** (a manual start): start it now from the flag's
  Release tab, or keep holding, with the date the strategy recorded.
- **A candidate variation**: widen its traffic, keep it as it is, or point the
  default back at the baseline. When they choose a change, make it with
  `update-agent-config` (`resource: "targeting"`, `env`, `fallthrough`,
  `confirm: true`) and read it back; in an environment that requires approval,
  create the request with `create-agent-config-approval` instead.

Never stop a rollout, turn a flag on or off, or change targeting unless the
person asks for that change in this stage. When they ask to stop a guarded
rollout, use `stop-guarded-rollout` with `outcome: "rollBack"` (or
`"rollForward"` when they choose to keep the new variation), and say which
variation that leaves serving.

### Step 5: Plan the Cleanup

For each temporary flag, from the strategy's cleanup condition:

- When the release has completed in every critical environment, check
  `get-removal-readiness` with `projectKey`, `flagKey`, and `env` for each
  critical environment, and report `safe`, `caution`, or `blocked` with the
  reasons.
- Say what removes it: Release Autopilot's auto-cleanup when the project has
  it on (it opens the pull request on its schedule), or a person or a later
  AI-DLC piece of work, which keeps the variation every critical environment
  serves and deletes the other path. Archive the flag only after the cleanup
  is deployed, and only when the person asks.

### Step 6: Write the Release Review

Write `launchdarkly-release-review.md` in this stage's record folder. When the
active space has the template `memory/templates/launchdarkly-release-review.md`,
fill its sections; they are:

- `## Release Status`: per flag and environment, released, in progress,
  paused by a regression, rolled back, held, or not started, with the metric
  that regressed when one did. Cite the setup record
  (`construction/launchdarkly-setup/launchdarkly-setup-record.md`).
- `## Decisions`: each decision the person made here, in their words, and
  what was done.
- `## AgentControl Rollouts`: per config, the variation served and the
  candidate's traffic per environment.
- `## Cleanup Plan`: per temporary flag, its removal condition, its readiness,
  and what removes it.
- `## Record`: exactly one fenced `json` block, the only one in the file:

```json
{
  "schema_version": 1,
  "project_key": "checkout",
  "flags": [
    {
      "key": "new-checkout-flow",
      "environments": [ { "key": "staging", "status": "released" }, { "key": "production", "status": "held" } ],
      "cleanup": { "ready": false, "removed_by": "auto-cleanup" }
    }
  ],
  "configs": [ { "key": "ticket-summary", "serving": { "staging": "baseline", "production": "baseline" } } ]
}
```

An environment `status` is `released`, `in-progress`, `paused`,
`rolled-back`, `held`, or `not-started`; `removed_by` is `auto-cleanup`,
`person`, or `later-work`.

### Step 7: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage launchdarkly-release-review --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never
perform one in prose, and never narrate this bookkeeping to the person.

### Step 8: Present Completion & Request Approval

Completion emoji: :checkered_flag:
Review path: `<record>/operation/launchdarkly-release-review/`
In the summary, say per flag where its release stands and what it waits for,
what the person decided, and when each temporary flag can be removed.
Standard 2-option approval (Approve / Request Changes).

## Sensors

This stage's output is a markdown artefact under `<record>/operation/launchdarkly-release-review/`.

Imports: `required-sections`, `upstream-coverage`.

Upstream targets: `launchdarkly-setup-record`.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
