# Run report - 2026-11-17-billing-fix
Scope: fix · Harness: Claude Code · Status: active · 2026-11-17 → -

Cost: $1.92 (tokens 497.9k / 34.2k)
Output: 1 stage approved, 1 bolt completed, 1 bolt failed, 2 artifacts, 1 human turn, 1h30m stage time
Ratios: $1.90/approved stage · $1.27/stage hour · rework 0% of USD

## By phase

| Phase | Stages | Time | Tokens in/out | USD | Reviews | Revisions |
|---|---|---|---|---|---|---|
| Construction | 2 | 1h30m | 497.9k / 34.2k | $1.92 | 1 | 0 |

## By stage

| Phase | Stage | Lead agent | Model(s) used | Visits | Outcome | Time | Cost (first visit) | Cost (rework) | Reviews | Revisions | Artifacts |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Construction | Code Generation | aidlc-developer-agent | opus-5-5 | 1 | approved | 1h30m | $1.90 | - | 1 | 0 | 1 |
| Construction | Build and Test | aidlc-quality-agent | opus-5-5 | 1 | in progress | - | $0.02 | - | 0 | 0 | 1 |

## By agent

| Agent | Stages led | USD | Tokens in/out |
|---|---|---|---|
| aidlc-developer-agent | 1 | $1.50 | 412k / 30k |
| aidlc-quality-agent | 1 | $0.02 | 900 / 200 |

### Sub-agents

| Sub-agent | Stages | USD | Tokens in/out |
|---|---|---|---|
| aidlc-architecture-reviewer-agent | 1 | $0.40 | 85k / 4k |

## By model

| Model | Construction | Total | Tokens in/out |
|---|---|---|---|
| opus-5-5 | $1.92 | $1.92 | 497.9k / 34.2k |

## Notes

- Tokens in include cache reads and writes.
