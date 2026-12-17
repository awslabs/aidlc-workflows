# LaunchDarkly SDK Wiring

Applies only when the brief names LaunchDarkly flags or AgentControl configs
(the launchdarkly plugin's release strategy and AgentControl design). It says
how to wire them so the code runs the same as before when a flag is off or
LaunchDarkly cannot be reached.

## Flags

- **SDK.** Use the LaunchDarkly SDK the code already has. When it has none,
  add the server-side SDK for its language (for example
  `@launchdarkly/node-server-sdk`, `launchdarkly-server-sdk` for Python,
  `github.com/launchdarkly/go-server-sdk/v7`), or the client-side SDK the
  strategy names for browser or mobile code. Initialize one client at startup
  with the SDK key read from configuration (an `LD_SDK_KEY` environment
  variable or the deployment's secret store), wait for initialization with a
  timeout, and close it at shutdown. Never put an SDK key in code or tests.
- **Context.** Build the evaluation context with the kind the strategy names
  (`user`, `organization`, ...) and a stable key; mark personal attributes
  private.
- **Evaluate.** Call the SDK's variation method with the exact flag key and
  the strategy's fallback as the default argument, for example
  `client.variation("new-checkout-flow", context, false)`, on every request
  rather than caching the value. Wrap the smallest scope that isolates the
  change at one branch point. Keep the old code path: it is the off path and
  the kill switch, and no new code may run on it.
- **Metric events.** For each metric the strategy plans, send its event with
  the SDK's `track` method, using the exact event key, where the behavior the
  metric measures happens.

## AgentControl configs

- **SDK.** Use the current handler-based AI SDK for the language:
  `launchdarkly-ai-server` (Python), `@launchdarkly/ai-node` (Node.js),
  `github.com/launchdarkly/go-ai-sdk` (Go), plus the handler package for the
  variation's provider and mode, as the design names them. Do not mix in the
  legacy AI SDK APIs (`LDAIClient`, `completion_config`, `agent_config`).
- **Call.** Build each config once at module scope from its key and handler,
  and call it once per user turn with the evaluation context and the
  template variables the design lists. Keep the model call the code had (or
  the one the design's baseline describes) as a separate fallback function.
- **Fallback.** The call raises when the config is disabled, missing, or
  LaunchDarkly cannot be reached: catch it and run the fallback, unless the
  SDK's inspect function says the config was served (then the model call
  itself failed, so raise). Count fallbacks in the application's own logs or
  metrics; LaunchDarkly records none for them.
- **Metrics.** The SDK records duration, success or error, tokens, tool
  calls, and judge scores. Never send `$ld:ai:*` events yourself. Send user
  feedback and business metrics with the tracking data the call returns.
- **Data.** Set content capture as the design says before the first model
  call. Shut the SDK down at exit so its events are flushed.

## Tests

- **Flags:** run each flagged path with the flag on and with it off through
  the SDK's test data source (`TestData` in `@launchdarkly/node-server-sdk/integrations`,
  `ldclient.integrations.test_data`, Go's `ldtestdata`, and the Java, .NET and
  Ruby SDKs' `TestData`) or the code's own flag mock, and run it once with the
  SDK offline or uninitialized to prove the fallback.
- **Configs:** run the served path with a fake LaunchDarkly client given to the
  AI SDK's init function and a handler that returns a fixed answer (no call to
  the model provider), and the fallback path with the config disabled or no
  SDK key.
- Unit tests never call LaunchDarkly or a model provider. Name each test
  after the path it proves, so the Build and Test stage can list it in the
  flag test matrix.
