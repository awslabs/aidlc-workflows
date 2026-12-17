---
target: aidlc-developer-agent
plugin: launchdarkly
fragments:
  - anchor: after-preflight
    order: 100
  - anchor: in:Collaboration
    order: 100
---

## fragment: after-preflight

**LaunchDarkly wiring (launchdarkly plugin, mandatory when the brief names LaunchDarkly flags or AgentControl configs):** wire each one as `launchdarkly-sdk-wiring.md` in your knowledge says: the exact key, the agreed fallback, the old code path kept as the off path, no SDK key in code, and tests on every path.

## fragment: in:Collaboration

- **Works with (launchdarkly)**: LaunchDarkly Release Agent (flag keys, fallbacks, and evaluation contexts), LaunchDarkly AgentControl Agent (config keys, fallback calls, and the metrics the code sends)
