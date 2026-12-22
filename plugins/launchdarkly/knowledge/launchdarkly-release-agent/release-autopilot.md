# Feature Flags and Release Autopilot

How LaunchDarkly separates deploying a change from releasing it, and the
choices a release engineer makes for each change. LaunchDarkly's own agent
skills (the `launchdarkly/ai-tooling` repository, and the guides the
LaunchDarkly MCP server lists with `get-skills`) go deeper on each topic; when
the session has them, `flag-release`, `launchdarkly-release-plans`,
`launchdarkly-guarded-rollout` and `launchdarkly-flag-cleanup` are the
references for the matching task.

## The release lifecycle

Release Autopilot moves a change through five steps. Each works on its own.

| Step | What happens | Who runs it |
|---|---|---|
| Classify | Decide whether the change needs a flag and which release plan fits | The LaunchDarkly GitHub app on a pull request, or an agent |
| Flag | Create the flag turned off and wrap the change in it | The GitHub app after `@launchdarkly approve`, or an agent |
| Release | Start each environment by its trigger and move it through its release plan | LaunchDarkly, once a release is recorded |
| Clean up | Open a pull request that removes the flag from the code | Auto-cleanup on a schedule, or an agent on demand |
| Archive | Archive the flag once nothing evaluates it | Auto-archive, or an agent after the person agrees |

Release Autopilot needs the product on the account, and the member's role
must allow what it does: `talkToVega` on the project's Vega resource,
`createAutomatedRolloutConfig` to record releases, `createFlagReleasePlan`
and `updateFlagReleasePlan` for flag release plans, and
`updateLifecycleSettings` to turn on auto-cleanup. A 403 means the role lacks
an action: stop and name the action for a LaunchDarkly admin.

## Release plans

- An **environment release plan** belongs to one environment: its phases,
  rollout steps (allocation and duration), and metrics. With metrics it is
  *guarded* and rolls back on a regression; without metrics it is
  *progressive* and nothing rolls it back. Each environment has at most one
  default plan.
- A **flag release plan** belongs to the project: the environments in release
  order, each with a trigger and either an environment release plan or an
  immediate release. A project has at most one default flag release plan.
  LaunchDarkly ships none, and the UI cannot edit them (the MCP server and the
  REST API can).
- A **flag release** is one release of one flag. It follows a flag release
  plan (`kind: "plan"`) or lists environments itself (`kind: "custom"`), and
  it is stored as an automated rollout config with a `config_id`. A flag has
  at most one active release.
- A release runs an environment plan's single phase on the flag's default rule
  for everyone. A plan with more than one phase, or a phase that targets an
  audience, cannot start a release.
- Editing a flag release plan does not change releases already started from
  it; editing an environment release plan does.

## Triggers

| Trigger | The environment starts when | Notes |
|---|---|---|
| `flag_eval` | The flag is first seen evaluating there | Default when none is named. Evaluation data can lag up to about an hour, and evaluations from tests or preview builds count |
| `webhook` | The deployment pipeline sends a deploy signal | Needs the pipeline step below |
| `manual` | A person clicks **Start release** on the flag's Release tab | Holds the environment |
| `promotion` | The environment before it finishes | Never on the first environment; held when the one before is held |

Environments release in order (`sequential` is the only execution mode): a
later environment waits for the one before it, whatever its own trigger.
LaunchDarkly cautions that a staging evaluation can start a chain that reaches
production early, so recommend a manual production start unless the change is
low-impact.

## Release intent

Sort every environment into one of three groups before recording anything:

- **Release**: a trigger that starts it (`flag_eval`, `webhook`, or
  `promotion` after a released environment).
- **Hold**: leave it out, or give it `manual`. "Not sure yet" is a hold. An
  environment that needs a plan but has no default and none named is held;
  never substitute another plan.
- **Excluded**: not part of this release at all.

A start date becomes `manual` plus a note: LaunchDarkly does not enforce
dates, so a person starts that environment on or after the date. A
segment-first rollout cannot be expressed as a release: hold the environment
and run a guarded rollout on a targeting rule after the deploy. A dependency
on another flag becomes a prerequisite on the parent flag's "on" variation.

Precedence: the person's intent, then the project's flag release plan, then
each environment's default plan. When no flag release plan exists or none
fits, a custom release built from each environment's plans is the normal path;
do not ask the person to create a flag release plan for it.

## Deploy signals

An environment with the `webhook` trigger starts when the pipeline tells
LaunchDarkly that a deploy finished. After each deploy to that environment the
pipeline sends:

- `POST https://app.launchdarkly.com/api/v2/projects/<projectKey>/automated-rollout-configs/signal-deploy`
- Headers: `Authorization` with an API access token kept in the pipeline's
  secret store (its role must allow `updateAutomatedRolloutConfig`), and
  `Content-Type: application/json`.
- Body: `repoFullName` (`owner/name`), `environmentKey`, and
  `deploymentTrigger`, the merge commit SHA of the latest merged pull request
  in the deploy; `applicationKey` when the flag release plan lists
  application keys.
- The response `outcome` is `recorded` (the release starts shortly) or
  `pending` (the merge is not recorded yet): retry `pending` after a short
  wait. One signal covers every pull request merged up to that commit.

The token never appears in code, logs, or AI-DLC artifacts.

## Guarded rollouts

- Traffic to the new variation rises step by step while the chosen metrics are
  compared against the control. A regression notifies the flag's maintainer
  and rolls back when automatic rollback is on. Too few contexts in a step
  also rolls back.
- Guarded steps are capped at 50% (allocation `50000`); LaunchDarkly completes
  the rollout after the last step passes, so never add a 100% step.
- One guarded rollout, progressive rollout, or experiment per flag per
  environment. Migration flags cannot use them.
- `stop-guarded-rollout` ends a rollout with `outcome: "rollBack"` (the
  default, serves the control variation) or `outcome: "rollForward"` (serves
  the new variation). Stopping is never a pause.

## Choosing guardrail metrics

Start from the metrics the environment's default release plan already uses
(`get-metrics` with `metricUsedIn: "guarded_rollouts"`). Prefer two or three
stable engineering metrics: an error rate, a latency, and one domain metric.
More than five raises false rollbacks. Use only metrics whose events are
flowing (`get-metric-events`) and whose analysis units include the context
kind the flag is evaluated with. When the flag-off path renders nothing (a
net-new feature), a feature-only metric has no control to compare against:
rely on service-level metrics, and say so. A guarded plan with no relevant
metric guards nothing.

## Flag conventions

- Keys are permanent and use letters, digits, `.`, `_` and `-`. Follow the
  project's naming convention (`get-projects` with `fullSettings: true` shows
  it, and existing keys show it in practice); otherwise use descriptive
  kebab-case with no ticket IDs or dates.
- A new flag is created off in every environment and serves its off
  variation. For a boolean flag, variation `true` is the new behavior and the
  off variation and the in-code fallback are `false`. For a multivariate flag,
  the control comes first and the off variation points at it.
- `temporary: true` unless the flag is a kill switch, an operational toggle,
  or an entitlement gate.
- Wrap the smallest scope that isolates the change, at a single branch point,
  and keep the old path: it is the off path and the kill switch.
- Flags evaluated in a browser or mobile SDK need client-side availability.
- Test both variations and the fallback (LaunchDarkly unreachable) path.

## Cleanup and archive

A temporary flag is ready to remove when it is launched (one variation served)
in every critical environment, no other flag lists it as a prerequisite, and
its code references are gone or known. `get-removal-readiness` answers
`safe`, `caution`, or `blocked` per environment; an active release blocks it.
The forward value is the variation every critical environment serves; when
environments differ, removal is not safe. Auto-cleanup opens one pull request
per repository on a schedule; auto-archive archives flags that stopped
receiving evaluations. Archive is reversible; delete is not.

## Never

- Turn a flag on, change its targeting, or toggle it after a release started:
  the release owns the flag.
- Send `override` as a release type, invent plan keys, stages, percentages, or
  waits, or copy a plan's steps into a call.
- Approve, decline, or work around an approval request. Changes in an
  environment that requires approval become an approval request with the
  blocked call's own instructions.
- Read, print, or ask for API tokens. The MCP server signs in on its own.
