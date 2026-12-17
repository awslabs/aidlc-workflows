# LaunchDarkly Flag Test Matrix

## Flags

One row per flag from the release strategy: the tests that run it with the
flag on, with it off, and with LaunchDarkly unreachable (the fallback), and
the result of each.

## AgentControl Configs

One row per config from the AgentControl design: the tests that run it with
the config served (a fake LaunchDarkly client and a fixed model answer) and on
its fallback (config disabled or LaunchDarkly unreachable), and the result of
each.

## Record

The one json block with the machine-readable results.
