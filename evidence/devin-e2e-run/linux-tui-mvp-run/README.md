# linux-tui-mvp-run — environment and manifest

Attended end-to-end run of a greenfield Bun/TypeScript string-stats utility
in the Devin CLI TUI. An operator drove the visible TUI in Konsole via an
attached tmux pane, answering questions and approval prompts. This was not an
ACP or automated e2e test run. See [SUMMARY.md](SUMMARY.md) for the verdict
and the forwarding-loop deviations.

## Environment

| Item | Value |
|------|-------|
| Date | 2026-12-15, 00:54:14–02:09:35 UTC (engine start and completion events) |
| Source checkout | `feat/devin-harness` at `63479281e`, clean before adding evidence |
| Install | Copy of `dist/devin/.` into a disposable Git project with a clean initial commit (`f5e408c`); installed skill, engine entry point, orchestrator and stage graph matched the packaged copies |
| Host | Ubuntu 22.04.5 LTS x86_64, Konsole, tmux 3.2a |
| Tools | Devin CLI `3000.17.20 (5f23852263c1)`, Bun `1.4.4` |
| Session model | `claude-haiku-5-5-medium` passed to `devin --model`; the TUI displayed `Claude Haiku 5.5 Medium`. Child model resolution was not measured. |
| Workflow settings | `mvp`, Standard depth; Guard Policy off from scope, Plan Approval and Summary Confirmation on; serial, unit-major Construction with reviewed checkpoints |

## Rerun

Build the copy-channel install with `bun scripts/package.ts devin`. Copy
`dist/devin/.` to a disposable Git project with an initial `package.json`
and `README.md` commit. Start the CLI below in a tmux pane in the project,
and attach the pane in the Linux desktop terminal. Confirm the model in the
TUI before starting the intent.

```bash
devin --model claude-haiku-5-5-medium
```

```text
/aidlc --scope mvp Build a small Bun/TypeScript string-stats utility with exactly 2 units: Unit 1 is the core stats library (word count, line count, char count) with unit tests; Unit 2 is a CLI wrapper that reads a file or stdin and prints stats with CLI tests.
```

Check that the Unit DAG contains exactly the library and its CLI dependent
before approving either code plan. Answer the presented summary, plan and
completion prompts through the TUI; approve tool permissions individually.
At completion, run `/aidlc --status` in the TUI and `bun test`,
`bun test --coverage` and `actionlint .github/workflows/ci.yml` in the project.

## Artifacts

| File | What it is |
|------|------------|
| `SUMMARY.md` | Verdicts, failures recovered during the run, and limits |
| `01-results.txt` | Selected fields from the TUI, engine audit and final state; local utility and CI check results |
| `MANIFEST.sha256` | SHA-256 of every other file in this directory |

Evidence is text-only under the
[retained-artifact policy](../../../docs/reference/research/devin/14-regression-and-evidence.md#retained-artifact-policy).
The extracts omit home and project paths, host and session identifiers,
message IDs and steering token values. No raw transcript, screenshot,
session database, generated state/audit tree or project snapshot is retained
in the repository.
