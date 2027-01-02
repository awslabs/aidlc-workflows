---
target: deployment-pipeline
plugin: launchdarkly
adds:
  consumes:
    - artifact: launchdarkly-release-strategy
      required: false
  scopes:
    - launchdarkly-release
fragments:
  - anchor: after-step:2
    order: 100
---

## fragment: after-step:2

### Step (launchdarkly): Deploy signals for the LaunchDarkly release

When `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md`
exists, it already answers the feature flag question: the work releases with
LaunchDarkly. List that question in the questions file as answered by the
release strategy instead of asking it again.

When any environment in its `## Record` has the `webhook` trigger, the CD
configuration from Step 3 must tell LaunchDarkly when that environment's
deploy finishes, or its release never starts. Add a step after each such
environment's deploy that sends LaunchDarkly's deploy signal:

- `POST https://app.launchdarkly.com/api/v2/projects/<projectKey>/automated-rollout-configs/signal-deploy`
  with `Content-Type: application/json` and an `Authorization` header holding
  a LaunchDarkly API access token.
- The JSON body has `repoFullName` (the repository as `owner/name`),
  `environmentKey` (the environment just deployed), and `deploymentTrigger`,
  the merge commit SHA of the latest merged pull request in the deploy (for
  example `$GITHUB_SHA` on a push to the main branch). Add `applicationKey`
  only when the flag release plan lists application keys.
- The token comes from the pipeline's secret store (for example a secret named
  `LD_API_TOKEN`) and is never printed. Say in `cd-config.md` that a person
  creates the token, with a role that allows `updateAutomatedRolloutConfig`,
  and the secret.
- The response `outcome` is `recorded` (the release starts shortly) or
  `pending` (LaunchDarkly has not recorded the merge yet). The step retries
  `pending` a few times with a short wait, and fails when the signal is never
  recorded.

Name the step in `cd-config.md` and `deployment-strategy.md`, and say in the
deployment strategy that the deploy ships the change turned off: the release,
which LaunchDarkly runs from the release strategy, decides who sees it. When
no environment uses `webhook`, the pipeline needs no LaunchDarkly step.
