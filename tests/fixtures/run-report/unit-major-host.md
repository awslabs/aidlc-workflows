# Run report — 2026-11-18-unit-walk · this host's share
Scope: classic · Harness: Kiro · Status: completed · 2026-11-18 → 2026-11-18

The cost here is this host's share of the run; the output is the whole run's. Run `/aidlc --run-report` for the whole run's cost.

Cost: 22.0 credits
Output: 6 stages approved, 2 units, 7 artifacts, 2 human turns, 1h59m stage time

## By phase

| Phase | Stages | Time | Credits | Reviews | Revisions |
|---|---|---|---|---|---|
| Inception | 1 | 10m | 2.0 | 0 | 0 |
| Construction | 5 | 1h49m | 20.0 | 1 | 1 |

## By stage

| Phase | Stage | Lead agent | Visits | Outcome | Time | Cost (first visit) | Cost (rework) | Reviews | Revisions | Artifacts | Sensors |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Inception | Delivery Planning | aidlc-delivery-agent | 1 | approved | 10m | 2.0 cr | — | 0 | 0 | 0 | — |
| Construction | Functional Design | aidlc-architect-agent | 1 | approved | 28m | 6.0 cr | — | 1 | 0 | 1 | 1✓ |
| Construction | NFR Requirements | aidlc-architect-agent | 1 | approved | 5m | 1.5 cr | — | 0 | 0 | 1 | — |
| Construction | NFR Design | aidlc-architect-agent | 1 | approved | 5m | 1.5 cr | — | 0 | 0 | 1 | — |
| Construction | Infrastructure Design | aidlc-aws-platform-agent | 0 | — | — | — | — | 0 | 0 | 0 | — |
| Construction | Code Generation | aidlc-developer-agent | 1 | approved | 51m | 9.0 cr | — | 0 | 1 | 2 | 1✓ 1✗ 1 not run |
| Construction | Build and Test | aidlc-quality-agent | 1 | approved | 20m | 2.0 cr | — | 0 | 0 | 1 | — |

## By agent

| Agent | Stages led | Credits |
|---|---|---|
| aidlc-architect-agent | 3 | 9.0 |
| aidlc-aws-platform-agent | 1 | — |
| aidlc-delivery-agent | 1 | 2.0 |
| aidlc-developer-agent | 1 | 9.0 |
| aidlc-quality-agent | 1 | 2.0 |

## Notes

- Kiro credits include sub-agent work in the lead agent's figure.
- A turn that crossed a stage boundary is charged to the stage where it ended.
- A Unit sent back for changes is reworked inside the same stage visit, so its rework cost is under Cost (first visit) (1 Unit sent back).
- 1 artifact is outside any one stage, so it is counted in the Output line only.
