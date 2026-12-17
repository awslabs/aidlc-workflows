---
slug: launchdarkly-setup
number: 3.9
name: LaunchDarkly Setup
plugin: launchdarkly
phase: construction
execution: CONDITIONAL
condition: Execute when the approved release strategy or AgentControl design plans a flag, metric, AgentControl config, or release that LaunchDarkly does not have yet. Skip when neither was produced or both plan nothing to create.
lead_agent: launchdarkly-release-agent
support_agents:
  - launchdarkly-agentcontrol-agent
mode: inline
produces:
  - launchdarkly-setup-record
consumes:
  - artifact: launchdarkly-release-strategy
    required: false
  - artifact: launchdarkly-agentcontrol-design
    required: false
  - artifact: launchdarkly-flag-test-matrix
    required: false
requires_stage:
  - build-and-test
sensors:
  - required-sections
scopes:
  - enterprise
  - feature
  - mvp
  - classic
  - workshop
  - launchdarkly-release
ars:
  targets: [r]
  cost: 2
inputs: <record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md (if produced), <record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design.md (if produced), <record>/construction/build-and-test/launchdarkly-flag-test-matrix.md (if produced)
outputs: launchdarkly-setup-record.md (under this stage's record dir, engine-resolved), with its machine-readable record in one json block
---

# LaunchDarkly Setup

Create in LaunchDarkly what the approved release strategy and AgentControl
design plan, now that the code that uses it is built and tested: metrics,
flags (created off), AgentControl configs serving their baseline, and the
release of each flag. This is the one launchdarkly stage that writes to
LaunchDarkly, and it writes only after the person says yes to the list of
changes.

## Steps

### Step 1: Load the Plans

- Read the `## Record` of `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md` (if produced).
- Read the `## Record` of `<record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design.md` (if produced).
- Read the `## Record` of `<record>/construction/build-and-test/launchdarkly-flag-test-matrix.md` (if produced), and each unit's `## LaunchDarkly Wiring` section in its `code-summary.md`.

When neither plan exists, or together they plan no flag, metric, config, or
release, run
`{{INVOKE}} engine orchestrate report --stage launchdarkly-setup --result skipped --reason 'Nothing to create in LaunchDarkly'`
and run `next`.

### Step 2: Connect to LaunchDarkly

Run the connection check in your `launchdarkly-mcp.md` knowledge. Use the
project key the plans recorded; never ask for it again. When the person
chooses to go on without LaunchDarkly, report the stage skipped with their
reason, as in Step 1, and say that the code keeps running its fallbacks until
the flags and configs exist.

### Step 3: Read What Already Exists

Read before listing any change:

- Each flag: `get-flags` with `projectKey`, `env` (the first environment in
  the release strategy), and `flagKey`. An existing flag of the same kind is
  reused; one of another kind stops the plan for that flag until the person
  decides.
- Each metric the strategy marks planned: `get-metrics` with `metricKey`.
- Each AgentControl config: `get-agent-configs` with `configKey` (its
  variations), and with `section: "targeting"` and `env` for each environment
  it will serve in. Each planned tool and snippet: `get-ai-tools`,
  `get-prompt-snippets`.

### Step 4: List the Changes and Ask Once

Build the list of changes, in the order Step 5 makes them, each in plain
words:

- "Create metric `checkout-completed` (counts the `checkout-completed` event; higher is better)".
- "Create flag `new-checkout-flow` (boolean, temporary, off in every environment, falls back to false)".
- "Create AgentControl config `ticket-summary` (completion) with variation `baseline` (Anthropic claude-sonnet-4-5)", "add variation `haiku-cost-test`", "attach tool `lookup-order`", "serve `baseline` in staging and production".
- "Record the release of `new-checkout-flow`: staging starts on its next deploy signal; production waits for a person to start it".

Say which planned items already exist and are reused. When the test matrix
shows a flag or config path failing or not tested, say so first: those
changes can reach people once released.

Ask with a structured question, recorded the way stage-protocol.md section 3
says: `{{INVOKE}} engine log decision --stage launchdarkly-setup` before it and
`{{INVOKE}} engine log answer --stage launchdarkly-setup` after it, with their
exact choice. Put the LaunchDarkly project and the whole list in the
question. Options: Make these changes /
Change something (say what) / Skip LaunchDarkly setup. When they skip, run
`{{INVOKE}} engine orchestrate report --stage launchdarkly-setup --result skipped --reason '<their reason>'`
and run `next`. When they change something, rebuild the list and ask again.

### Step 5: Make the Changes

Make the changes in this order, reading each one back, and follow the write
discipline in your `launchdarkly-mcp.md` knowledge. Stop at the first error
that a later change depends on (no release for a flag that was not created),
tell the person in one line with the error's own words, and offer to try that
change again or to go on without it.

1. **Metrics**: `create-metric` with `projectKey`, `key`, `name`, `kind:
   "custom"`, `eventKey`, `measureType`, `successCriteria`, and
   `analysisUnits` (the flag's context kind).
2. **Flags**: `create-flag` with `projectKey`, `key`, `name`, `kind`,
   `temporary`, `description` (what it guards), `tags`, and `defaults` whose
   `offVariation` is the index of the fallback value (for a boolean flag,
   `{"onVariation": 0, "offVariation": 1}`: variation 0 is `true`); add the
   maintainer and `clientSideAvailability` when the strategy names them. Read
   each back with `get-flags`.
3. **AgentControl**, every call with `projectKey`:
   - tools first, with `create-ai-tool` (`key`, `description`, and `schema`
     taken from the code's own definition, never hand-written);
   - snippets, with `create-prompt-snippet` (`key`, `name`, `text`);
   - each config with its baseline, with `create-agent-config`
     (`resource: "config"`, `configKey`, `name`, `mode`, `variationKey`,
     `variationName`, `modelConfigKey`, `modelName`, `parameters`, and
     `messages` for completion mode or `instructions` for agent mode);
   - each candidate, with `create-agent-config` (`resource: "variation"`,
     `configKey`, `variationKey`, `variationName`, `sourceVariationKey` set to
     the baseline, and only the field the candidate changes);
   - tools on a variation, with `update-agent-config` (`resource:
     "variation"`, `configKey`, `variationKey`, `tools` as `{key, version}`
     sent alone, `confirm: true`), and judges the same way with
     `judgeConfiguration`;
   - the baseline as each environment's default, with `update-agent-config`
     (`resource: "targeting"`, `configKey`, `env`, `fallthrough:
     {"variationKey": "<baseline>"}`, `confirm: true`). A config created
     through the MCP server serves its disabled variation until this is set.
   A candidate's first audience is set only when the design names one for
   this step. Read each config back with `get-agent-configs` (`section:
   "targeting"` and `env` for its targeting).
4. **Releases** the strategy has AI-DLC record: `create-flag-release` with
   `projectKey`, `flagKey`, and `confirm: true`.
   - A plan release: `kind: "plan"` and `flagReleasePlanKey`.
   - A custom release: `kind: "custom"`, `executionMode: "sequential"`, and
     `environments` in release order: an `immediate` environment as
     `{"environmentKey": "<key>"}`; any other released or held environment as
     `{"environmentKey": "<key>", "releaseType": "policy", "triggerType": "<trigger>"}`
     plus `environmentReleasePlanKey` when the strategy names a plan; an
     excluded environment left out.
   - A multivariate flag adds `startingVariationId` and `endingVariationId`
     from the `_id` of its variations in `get-flags`.
   - Add `pullRequest` (`repoFullName` as `owner/name` and `number`) only when
     the person names the pull request this change ships in.
   Note the returned `config_id` and report every warning. For a release the
   strategy leaves to Release Autopilot, record nothing and say it is approved
   on the pull request with `@launchdarkly approve release`.

An environment that requires approval answers that the change needs it:
create the approval request (`create-approval-request` for a flag,
`create-agent-config-approval` for a config) with the reviewers the person
names, share its link, and record the change as waiting for approval. Never
approve it.

### Step 6: Write the Setup Record

Write `launchdarkly-setup-record.md` in this stage's record folder. When the
active space has the template `memory/templates/launchdarkly-setup-record.md`,
fill its sections; they are:

- `## Changes Made`: each change in the order made, created, reused, skipped,
  failed, or waiting for approval, with the reason for anything not created.
- `## Releases`: per flag, who records its release, the `config_id` of a
  release AI-DLC recorded, and each environment with its trigger and what
  starts it.
- `## Kill Switches`: per flag, the fastest safe way to turn the change off:
  during a guarded rollout, stop it with `stop-guarded-rollout` and
  `outcome: "rollBack"`; otherwise turn its targeting off with `toggle-flag`
  (`on: false`), which serves its off variation, the same value as the code's
  fallback. Per config, point the default back at the baseline, or turn its
  targeting off so the code falls back. Name who can do it in an environment
  that requires approval.
- `## Record`: exactly one fenced `json` block, the only one in the file:

```json
{
  "schema_version": 1,
  "project_key": "checkout",
  "metrics": [ { "key": "checkout-completed", "status": "created" } ],
  "flags": [ { "key": "new-checkout-flow", "status": "created" } ],
  "configs": [ { "key": "ticket-summary", "status": "created", "variations": ["baseline"], "serving": { "staging": "baseline", "production": "baseline" } } ],
  "releases": [
    {
      "flag": "new-checkout-flow",
      "recorded_by": "aidlc",
      "status": "recorded",
      "config_id": "<config_id from create-flag-release>",
      "environments": [ { "key": "staging", "trigger": "webhook" }, { "key": "production", "trigger": "manual" } ],
      "warnings": []
    }
  ]
}
```

`status` is `created`, `reused`, `skipped`, `failed`, `approval-requested`, or
for a release `recorded` or `left-to-github-app`. Copy no API token, SDK key,
or member ID into the file.

### Step 7: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage launchdarkly-setup --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never
perform one in prose, and never narrate this bookkeeping to the person.

### Step 8: Present Completion & Request Approval

Completion emoji: :gear:
Review path: `<record>/construction/launchdarkly-setup/`
In the summary, say what was created and reused, that every new flag is off
everywhere, what starts each environment's release, and anything that failed
or waits for approval.
Standard 2-option approval (Approve / Request Changes).

## Sensors

This stage's output is a markdown artefact under `<record>/construction/launchdarkly-setup/`.

Imports: `required-sections`.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
