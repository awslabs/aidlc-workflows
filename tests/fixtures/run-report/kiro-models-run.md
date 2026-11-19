# Run report — 2026-11-18-models
Scope: classic · Harness: Kiro · Status: completed · 2026-11-18 → 2026-11-18

Cost: 12.0 credits
Output: 3 stages approved, 0 artifacts, 2h0m stage time
Ratios: 4.0 credits/approved stage · 6.0 credits/stage hour · rework 17% of credits

## By phase

| Phase | Stages | Time | Credits | Reviews | Revisions |
|---|---|---|---|---|---|
| Inception | 2 | 1h0m | 7.0 | 0 | 0 |
| Construction | 1 | 1h0m | 5.0 | 0 | 0 |

## By stage

| Phase | Stage | Lead agent | Model(s) used | Visits | Outcome | Time | Cost (first visit) | Cost (rework) | Reviews | Revisions | Artifacts |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Inception | Requirements Analysis | aidlc-product-agent | Auto (chosen by Kiro) | 1 | approved | 30m | 4.0 cr | — | 0 | 0 | 0 |
| Inception | Application Design | aidlc-architect-agent | Auto (chosen by Kiro) | 1 | approved | 30m | 3.0 cr | — | 0 | 0 | 0 |
| Construction | Code Generation | aidlc-developer-agent | claude-sonnet-4.5, claude-sonnet-4.5 + Auto (chosen by Kiro) | 2 | approved | 1h0m | 3.0 cr | 2.0 cr | 0 | 0 | 0 |

## By agent

| Agent | Stages led | Credits | Configured | Used |
|---|---|---|---|---|
| aidlc-architect-agent | 1 | 3.0 | claude-opus-5-5 · high · agent setting ⚠ | Auto (chosen by Kiro) 3.0 cr |
| aidlc-developer-agent | 1 | 5.0 | varies ⚠ | claude-sonnet-4.5 4.0 cr, claude-sonnet-4.5 + Auto (chosen by Kiro) 1.0 cr |
| aidlc-product-agent | 1 | 4.0 | Auto (chosen by Kiro) · session | Auto (chosen by Kiro) 4.0 cr |

Sub-agent runs (no credit figure of their own): aidlc-architecture-reviewer-agent ×2, 2m on Auto (chosen by Kiro)

## By model

| Model | Inception | Construction | Total |
|---|---|---|---|
| Auto (chosen by Kiro) | 7.0 cr | — | 7.0 cr |
| claude-sonnet-4.5 | — | 4.0 cr | 4.0 cr |
| claude-sonnet-4.5 + Auto (chosen by Kiro) | — | 1.0 cr | 1.0 cr |

## Notes

- Kiro credits include sub-agent work in the lead agent's figure.
- A turn that crossed a stage boundary is charged to the stage where it ended.
- aidlc-architect-agent was configured for claude-opus-5-5 but ran on Auto (chosen by Kiro).
- aidlc-developer-agent was configured for claude-sonnet-4.5 but part of its work ran on Auto (chosen by Kiro).
- aidlc-developer-agent's configured model changed during the run (Code Generation (visit 1): claude-sonnet-4.5 · agent setting; Code Generation (visit 2): session model · medium · group).
- A Kiro turn that used several models is shown under all of them together (Kiro gives one credit figure per turn).
