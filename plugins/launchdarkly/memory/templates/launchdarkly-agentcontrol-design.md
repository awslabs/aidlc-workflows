# LaunchDarkly AgentControl Design

## LaunchDarkly Project

The project key, and the environments that will serve each config.

## Configs

One entry per config: key, name, mode, the units and call site with the
requirement IDs, context kind, template variables, and the AI SDK packages.

## Variations

Per config: the baseline and each candidate, with model, parameters, and
prompt or instructions, and the hypothesis each candidate tests.

## Tools, Snippets and Judges

Per config: the tools, snippets, judges and sampling rates it attaches.

## Fallback and Data Handling

Per config: what the code does when the config is disabled or LaunchDarkly
cannot be reached, whether prompts and completions may be captured in traces,
and which context attributes are private.

## Rollout

Per config and environment: what is served first, how a candidate reaches
more people, and how it is rolled back.

## Record

The one json block with the machine-readable design.
