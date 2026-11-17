# Run report — 2026-11-18-unit-walk
Scope: classic · Harness: Kiro · Status: completed · 2026-11-18 → 2026-11-18

Cost: 20.0 credits
Output: 5 stages approved, 1 unit, 7 artifacts, 2 human turns, 1h12m stage time
Ratios: 20.0 credits/unit · 4.0 credits/approved stage · 16.7 credits/stage hour · rework 0% of credits

## By phase

| Phase | Stages | Time | Credits | Reviews | Revisions |
|---|---|---|---|---|---|
| Construction | 5 | 1h12m | 20.0 | 1 | 1 |

## By stage

| Phase | Stage | Lead agent | Visits | Outcome | Time | Cost (first visit) | Cost (rework) | Reviews | Revisions | Artifacts | Sensors |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Construction | Functional Design | aidlc-architect-agent | 1 | approved | 20m | 6.0 cr | — | 1 | 0 | 1 | 1✓ |
| Construction | NFR Requirements | aidlc-architect-agent | 1 | approved | 4m | 1.5 cr | — | 0 | 0 | 1 | — |
| Construction | NFR Design | aidlc-architect-agent | 1 | approved | 4m | 1.5 cr | — | 0 | 0 | 1 | — |
| Construction | Code Generation | aidlc-developer-agent | 1 | approved | 24m | 9.0 cr | — | 0 | 1 | 2 | 1✓ 1✗ 1 not run |
| Construction | Build and Test | aidlc-quality-agent | 1 | approved | 20m | 2.0 cr | — | 0 | 0 | 1 | — |

## By agent

| Agent | Stages led | Credits |
|---|---|---|
| aidlc-architect-agent | 3 | 9.0 |
| aidlc-developer-agent | 1 | 9.0 |
| aidlc-quality-agent | 1 | 2.0 |

## Notes

- Kiro credits include sub-agent work in the lead agent's figure.
- A turn that crossed a stage boundary is charged to the stage where it ended.
- A Unit sent back for changes is reworked inside the same stage visit, so its rework cost is under Cost (first visit) (1 Unit sent back).
- 1 artifact is outside any one stage, so it is counted in the Output line only.
