# LaunchDarkly Release Strategy

## LaunchDarkly Project

The project key, and its environments in release order with the critical ones
marked.

## Flags

One row per flag: key, name, kind, temporary, fallback, the units that
evaluate it, the context kind, what it guards (with the requirement IDs),
maintainer, and the condition for removing it.

## Changes Without a Flag

Each change that ships without a flag, and why it needs none.

## Release Plan

Per flag: who records the release, the flag release plan or "custom", and
each environment with its intent (release, hold, excluded), trigger, and
environment release plan.

## Guardrail Metrics

Per flag and environment, the metrics that guard the release, and whether
each exists or is planned.

## Record

The one json block with the machine-readable strategy.
