---
slug: launchdarkly-release-strategy
number: 2.95
name: LaunchDarkly Release Strategy
plugin: launchdarkly
phase: inception
execution: CONDITIONAL
condition: Execute when the work changes behavior that people or other systems will see and the team releases through LaunchDarkly. Skip when the person chooses to go on without LaunchDarkly for this work.
lead_agent: launchdarkly-release-agent
support_agents:
  - aidlc-pipeline-deploy-agent
mode: inline
summary_confirmation: if-present
produces:
  - launchdarkly-release-strategy
consumes:
  - artifact: requirements
    required: true
  - artifact: stories
    required: false
  - artifact: unit-of-work
    required: false
  - artifact: components
    required: false
requires_stage:
  - requirements-analysis
  - units-generation
sensors:
  - required-sections
  - upstream-coverage
  - launchdarkly-plan-check
scopes:
  - enterprise
  - feature
  - mvp
  - classic
  - workshop
  - launchdarkly-release
ars:
  targets: [r, ua]
  cost: 2
inputs: <record>/inception/requirements-analysis/requirements.md, <record>/inception/user-stories/stories.md (if produced), <record>/inception/units-generation/unit-of-work.md (if produced), <record>/inception/domain-design/components.md (if produced), the LaunchDarkly project read through the LaunchDarkly MCP server
outputs: launchdarkly-release-strategy.md (under this stage's record dir, engine-resolved), with its machine-readable record in one json block
---

# LaunchDarkly Release Strategy

Decide which changes in this work ship behind a LaunchDarkly feature flag, and
how each flag is released: which environments release it, in what order, by
which trigger and release plan, and which metrics guard it. This stage only
reads LaunchDarkly. It creates nothing; LaunchDarkly Setup, at the end of
Construction, makes the changes after the person confirms them.

## Steps

### Step 1: Load Prior Context

- Read the requirements from `<record>/inception/requirements-analysis/requirements.md`.
- Read the stories from `<record>/inception/user-stories/stories.md` (if produced).
- Read the units from `<record>/inception/units-generation/unit-of-work.md` (if produced). Zero-Unit work treats the whole change as one unit.
- Read the components from `<record>/inception/domain-design/components.md` (if produced).
- On brownfield, read the code knowledge base at `aidlc/spaces/<active-space>/codekb/<repo>/` (technology stack, dependencies): note whether the code already uses a LaunchDarkly SDK, how it builds evaluation contexts, and how it names flags.

### Step 2: Connect to LaunchDarkly

Run the connection check in your `launchdarkly-mcp.md` knowledge. When the
person chooses to go on without LaunchDarkly, run
`{{INVOKE}} engine orchestrate report --stage launchdarkly-release-strategy --result skipped --reason '<their reason>'`
and run `next`.

Find the project. Use the project the code or the person already names (an
SDK configuration, an environment file, the request); otherwise call
`get-projects` once with a `query` from the application's name. When exactly
one project clearly matches, use it and say which. When none or several do,
ask the person now, because every read below needs it: a structured question
recorded the way stage-protocol.md section 3 says
(`{{INVOKE}} engine log decision --stage launchdarkly-release-strategy` before
it and `{{INVOKE}} engine log answer --stage launchdarkly-release-strategy`
after it), listing the candidates. Then call `get-projects` with that
`projectKey` and `fullSettings: true` to list its environments
(`critical: true` marks production) and read its naming convention.

### Step 3: Decide Which Changes Ship Behind a Flag

List the behavior changes the requirements and stories ask for, per unit. A
change needs a flag when its shipping code adds or changes any of these: a call
to another service or a model, where an existing call goes, caching, behavior
on failure, a new action people can take, removed behavior, or stored data.
Tests, documentation, and dependency-only changes do not. A data migration
needs a migration plan, not a release flag; note it.

- Search for a flag that already guards the same code path (`get-flags` with
  `query` for the feature area and `env` set to one of the project's
  environment keys) and reuse it rather than adding one.
- Prefer one temporary boolean flag per change. Do not flag every function.
- For each flag, settle its key (the project's convention), name, kind,
  `temporary`, fallback (the behavior before the change: `false` for a
  boolean), the unit or units that evaluate it, the evaluation context kind,
  whether a browser or mobile SDK evaluates it (client-side availability), its
  maintainer, and the condition under which a temporary flag is removed.
- Record each change that ships without a flag, with the reason.

### Step 4: Plan Each Flag's Release

Read the project's plans before proposing anything:

- `get-flag-release-plans` with the `projectKey`: note the default plan and
  each plan's environments, triggers, and environment release plans. An
  answer that the account's plan does not include flag release plans ("Plan
  does not allow this operation") means a custom release from each
  environment's plans; a different role will not change it. Any other failed
  read stops this step: tell the person which read failed and offer to try
  again or to go on with flags only (no release).
- `get-environment-release-plans` for each environment the release will reach:
  note the default plan, its steps, and whether it has metrics (guarded) or
  not (progressive). An environment with no release plan at all can release
  at once on its trigger (`immediate`), be held, or get a guarded rollout a
  person starts after the deploy; ask which (Step 6) rather than picking one.

Then, for each flag, sort every environment into release, hold, or excluded,
following the release intent rules in your `release-autopilot.md` knowledge:
use the default flag release plan when it fits, otherwise a custom release
from each environment's default plan. Recommend a manual start for every
critical environment unless the change is low-impact, and ask (Step 6). A
start date becomes a manual trigger plus a note that a person starts it on or
after that date.

Decide who records the release:

- **AI-DLC records it at LaunchDarkly Setup** (`aidlc`): works with or without
  the LaunchDarkly GitHub app.
- **Release Autopilot proposes it on the pull request** (`github-app`): only
  when the person says the repository is mapped to this project with
  auto-release on; they approve it there with `@launchdarkly approve release`.

Choose the guardrail metrics with the rules in your `release-autopilot.md`
knowledge (`get-metrics` with `metricUsedIn: "guarded_rollouts"`, then
`get-metric-events` for the events they read). Mark a metric that does not
exist yet as planned, with the event key the code will send, how it is
measured (`count`, `occurrence`, or `value`), and whether higher or lower is
better: LaunchDarkly Setup creates it after the person agrees, and the code
sends its event.

### Step 5: Check the Strategy Against the Units

Every unit that evaluates a flag must be one the units or the brownfield code
name, and every flag's evaluation context kind must be the randomization unit
of the environment release plans that guard it; when it is not, the rollout
cannot measure the flag (LaunchDarkly reports too few samples and rolls back).
Fix the strategy or ask.

### Step 6: Ask What Only the Person Can Decide

When a decision is not settled by the requirements, the project's plans, or
the code, create the questions file `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy-questions.md`
and follow the stage-protocol.md question flow, then its consolidated summary
confirmation. Typical questions, each with your recommendation:

- Whether a change you are unsure about ships behind a flag.
- For each critical environment: release automatically after the deploy, or
  hold for a manual start.
- Which flag release plan, when several fit and none is the default.
- Who records the release: AI-DLC at LaunchDarkly Setup, or Release Autopilot
  on the pull request.
- The maintainer, when the project requires a team maintainer.

Never ask what a read already answered.

### Step 7: Write the Release Strategy

Write `launchdarkly-release-strategy.md` in this stage's record folder. When
the active space has the template `memory/templates/launchdarkly-release-strategy.md`,
fill its sections; they are:

- `## LaunchDarkly Project`: the project key and its environments in release
  order, critical ones marked.
- `## Flags`: one row per flag: key, name, kind, temporary, fallback, the
  units that evaluate it, the context kind, what it guards (cite the
  requirement IDs from `inception/requirements-analysis/requirements.md`),
  maintainer, and the cleanup condition.
- `## Changes Without a Flag`: each change and why it needs none.
- `## Release Plan`: per flag, who records the release, the flag release plan
  or "custom", and each environment with its intent (release, hold,
  excluded), trigger, and environment release plan.
- `## Guardrail Metrics`: per flag and environment, the metrics and whether
  each exists or is planned.
- `## Record`: exactly one fenced `json` block, the only one in the file:

```json
{
  "schema_version": 1,
  "project_key": "checkout",
  "flags": [
    {
      "key": "new-checkout-flow",
      "name": "New checkout flow",
      "kind": "boolean",
      "temporary": true,
      "fallback": false,
      "units": ["checkout-service"],
      "context_kind": "user",
      "client_side": false,
      "guards": "FR3 one-page checkout",
      "maintainer": null,
      "cleanup": "Remove once launched in production for 14 days with no regression",
      "release": {
        "recorded_by": "aidlc",
        "mode": "custom",
        "flag_release_plan": null,
        "environments": [
          { "key": "staging", "intent": "release", "trigger": "webhook", "release_plan": null },
          { "key": "production", "intent": "hold", "trigger": "manual", "release_plan": "prod-guarded", "not_before": null }
        ]
      },
      "metrics": [
        { "key": "checkout-error-rate", "status": "exists" },
        { "key": "checkout-completed", "status": "planned", "event_key": "checkout-completed", "measure_type": "occurrence", "success_criteria": "HigherThanBaseline" }
      ]
    }
  ],
  "unflagged": [
    { "change": "FR7 receipt wording", "reason": "Copy change with no new code path" }
  ]
}
```

`recorded_by` is `aidlc` or `github-app`; `mode` is `plan` (with
`flag_release_plan`) or `custom`; `intent` is `release`, `hold`, or
`excluded`; `trigger` is `flag_eval`, `webhook`, `manual`, or `promotion`;
`release_plan` is an environment release plan key, or `null` for the
environment's default plan; `immediate: true` on an environment releases it
at once with no plan; a metric's `status` is `exists` or `planned`, and a
planned metric carries `event_key`, `measure_type` (`count`, `occurrence`, or
`value`), and `success_criteria` (`HigherThanBaseline` or
`LowerThanBaseline`). When no change needs a flag, `flags` is empty and every
change is in `unflagged`.

### Step 8: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage launchdarkly-release-strategy --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never
perform one in prose, and never narrate this bookkeeping to the person.

### Step 9: Present Completion & Request Approval

Completion emoji: :triangular_flag_on_post:
Review path: `<record>/inception/launchdarkly-release-strategy/`
In the summary, name each flag and, per critical environment, whether it
releases after the deploy or waits for a person, and say that nothing was
created in LaunchDarkly yet.
Standard 2-option approval (Approve / Request Changes).

## Sensors

This stage's output is a markdown artefact under `<record>/inception/launchdarkly-release-strategy/`.

Imports: `required-sections`, `upstream-coverage`, `launchdarkly-plan-check`.

Upstream targets: `requirements`. `launchdarkly-plan-check` reads the `## Record` block: flag keys, fallbacks, cleanup conditions, and that no held environment has a trigger that would start it.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
