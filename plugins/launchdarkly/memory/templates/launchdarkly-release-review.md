# LaunchDarkly Release Review

## Release Status

Per flag and environment: released, in progress, paused by a regression,
rolled back, held, or not started, with the metric that regressed when one
did.

## Decisions

Each decision the person made in this stage, in their words, and what was
done about it.

## AgentControl Rollouts

Per config: the variation served, the candidate and how far it has rolled
out, and what its monitoring shows.

## Cleanup Plan

Per temporary flag: its removal condition, whether it is ready, and what
removes it (auto-cleanup, a person, or later work).

## Record

The one json block with the machine-readable review.
