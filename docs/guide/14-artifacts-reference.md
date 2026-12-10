# Artifacts Reference

Every AI-DLC workflow produces artifacts under its **intent record dir** —
`aidlc/spaces/<space>/intents/<YYMMDD>-<label>/` (where `<space>` is `default`
unless a non-default space is in play, and `<YYMMDD>-<label>` is the intent dir;
written `<record>/` below). This chapter is a complete reference for the
directory structure, per-artifact descriptions, lifecycle, and git policy.

---

## Directory Tree

This is the complete set of places an artifact can land, not what a fresh record
looks like. Intent creation makes one folder per phase your scope runs (plus
`verification/`); the rest appear as work happens, and a per-stage folder is
created the first time that stage writes.

Framework files share one `.aidlc-engine/` directory beside the human artifacts.
After an upgrade, existing audit rows still verify reviews at their recorded
paths. Sensor findings and summary authorizations use their older directories
only while the corresponding new directory is absent. New writes use
`.aidlc-engine/`; other transient or derived files are recreated there.

```
aidlc/spaces/<space>/intents/<YYMMDD>-<label>/   # one record dir per intent
  aidlc-state.md                    # Workflow state (commit)
  project-description.json          # Your first request, exactly as given (commit)
  audit/                            # Audit trail — per-clone shards (commit)
    <host>-<clone>.md               # this clone's shard; readers glob + merge by timestamp
  run-report.md                     # What the whole run cost and produced, by phase, stage and agent (gitignore)
  run-report/                       # Each clone's own cost report (commit)
    <clone-id>.md                   # this clone's share of the cost, beside the run's output per stage
    <clone-id>-<unit>.md            # the same for a team Unit worked in this clone
  usage/                            # Usage shares — one per clone, and per Unit a clone works (commit)
    <clone-id>.json                 # this clone's tokens, USD and credits for the run; the report sums them all
    <clone-id>-<unit>.json          # what this clone spent on a team Unit it claimed
  .aidlc-engine/                    # Framework state (gitignore)
    sensors/                       # Advisory findings and type-check cache
    reviews/                       # Digest-bound review records and drafts
    summary-authorization/         # Active summary confirmations
    source-review/                 # Local reviewed-source snapshots
    hooks-health/                  # Hook heartbeats and drop counters
    plan.json                      # Derived scope plan
    state-writes.json              # Recent state writes, for doctor
    stop-hook/                     # No-progress guard counters
    human-turn                     # Last human prompt marker
    engine-touch                   # Last engine advance marker
    turn-end                       # Last step that ended the turn, until the person replies
    reviewer-dispatch.json         # Active per-unit reviewer scope
    document-input-path            # Document input handoff
    active-directive.json           # Transient execution cursor
    active-directive.lock/          # Cursor coordination
    guard-refusals/                 # Repeated refusal counters
    steering-token-key             # Local continuation signing key
    codekb-stage-<repo>/            # Temporary CodeKB candidates
  runtime-graph.json                # Execution telemetry view (gitignore)

  verification/                     # Phase boundary checks (commit)
    phase-check-ideation.md         # written by Approval and Handoff
    phase-check-inception.md        # written by Delivery Planning
    phase-check-construction.md     # written by CI Pipeline

  initialization/                   # Phase 0: stays empty (state and audit only)

  ideation/                         # Phase 1 artifacts
    intent-capture/
    market-research/                (conditional)
    feasibility/                    (conditional)
    scope-definition/
    team-formation/                 (conditional)
    rough-mockups/                  (conditional)
    approval-handoff/

  inception/                        # Phase 2 artifacts
    practices-discovery/            (conditional)
    requirements-analysis/
    user-stories/                   (conditional)
    refined-mockups/                (conditional)
    domain-design/             (conditional)
    units-generation/
    contract-design/           (conditional)
    delivery-planning/

  construction/                     # Phase 3 artifacts
    {unit-name}/                    (per unit of work, repeated)
      functional-design/            (conditional)
      nfr-requirements/             (conditional)
      nfr-design/                   (conditional)
      infrastructure-design/        (conditional)
      code-generation/
    build-and-test/
    ci-pipeline/                    (conditional)

  operation/                        # Phase 4 artifacts
    deployment-pipeline/            (conditional)
    environment-provisioning/       (conditional)
    deployment-execution/           (conditional)
    observability-setup/            (conditional)
    incident-response/              (conditional)
    performance-validation/         (conditional)
    feedback-optimization/          (conditional)

  archive/                          (created on-demand)
    {ISO-date}-{stage-name}/
```

`run-report.md` is the run's cost and output report: what each phase, stage
and agent cost (tokens and USD on Claude Code, credits on Kiro, with no cost
columns when usage tracking is off or the harness records none) set against
what it produced (time, outcome, reviews, revisions, units, artifacts, sensor
results, human turns). It also counts the questions each stage asked, per
stage, per phase and for the run: every `[Answer]:` tag in the stages'
`<stage>-questions.md` files as they are now, answered or not, each question
counting the same; what you only sign off (a stage's summary confirmation, a
code plan's approval) is not counted. A run that has a `stories.md` gets a "User stories" section: the
granularity you chose in the User Stories stage (coarse, in-between or fine,
from the `**Granularity:**` line of `stories.md`; `-` when the file has no such
line), the number of stories and of story groups, and the acceptance criteria
per story as an average with the lowest and highest, all read from the `US` and
`AC` ids (`-` when the file has no such id). When the run recorded which models ran, it also shows
the models each stage used, the cost per model and per phase, and for each agent
the model it was configured for beside the models it ran on, with a `⚠` and a
note where they differ (for example an agent set to a model that ran on Kiro's
Auto). Its costs are the sum of every file in `usage/`, one per
clone, so a teammate's clone sees the whole run, not only its own share. It is
local and git-ignored, since each clone writes it from its own view of the
run; `/aidlc --run-report` writes it again whenever you want to see it.

`run-report/<clone-id>.md` is the committed one: this clone's share of the
cost, by phase, stage (visits, first visit and rework) and agent, beside the
run's output per stage (outcome, time, reviews, revisions, artifacts, sensor
results), so a reader can see what the cost bought. It has no ratios, since one
clone's cost set against the whole run's units or stages would mislead. Each
clone writes only its own, as with `usage/`, so the files never conflict in a
merge.

In a checkout working a team Unit, the clone's share and its own report are
named for the clone and the Unit (`usage/<clone-id>-<unit>.json`,
`run-report/<clone-id>-<unit>.md`) and hold what the clone spent while the
Unit's claim held; what it spent before the claim or after the Unit landed
stays in `<clone-id>.json`. Each usage is in one file only, so the sum counts
it once, and two Units worked in one checkout are two files. Publishing the
Unit commits them with it, and landing it brings them onto main like the
Unit's own files, so main's whole-run report includes every Unit's cost. A
clone with no usage of its own writes no report of its own. AI-DLC rewrites both reports after each stage completes, at the end of
the workflow, and at the end of each turn. Neither report nor any usage share
holds a user or host name. See
[Token Usage and Cost Tracking](../reference/06-hooks-and-tools.md#token-usage-and-cost-tracking).

Inside a stage folder are the stage's artifacts, its questions file, its
`memory.md` diary when learnings are on, and `reviews/review-NN.md`: a readable
copy of each review of the stage, numbered in the order the verdicts came. After
Intent Capture on the `mvp` plan, with Feasibility started, one record held
(captured, `.aidlc-engine/` left out):

```text
aidlc/spaces/default/intents/261013-inventory-api/
  aidlc-state.md
  project-description.json
  runtime-graph.json
  audit/
    <host>-<clone>.md
  construction/
  ideation/
    feasibility/
      feasibility-questions.md
      memory.md
    intent-capture/
      intent-capture-questions.md
      intent-statement.md
      memory.md
      reviews/
        review-01.md
      stakeholder-map.md
  inception/
  initialization/
  verification/
```

**The 9 reverse-engineering deliverables are not in the record dir.** They
(`architecture.md`, `code-structure.md`, `technology-stack.md`, …) land one
level up, in the space-level per-repo CodeKB —
`aidlc/spaces/<space>/codekb/<repo>/` — one store per repo rather than a copy
per intent. When the project folder is itself the repo, `<repo>` starts as the
folder's name (the main checkout's name in a linked git worktree), with each
character other than a letter, a digit, `.`, `_` or `-` made a hyphen (`portal app` is `portal-app`;
the folder keeps its name), and stays with the store: a moved, renamed or copied project folder keeps reading the same
store. The exception is a space holding two or more stores that no intent
records as its repo: there the current folder name is used, and the next step
can warn that completed stage results have drifted. On each applicable
brownfield intent, the stage checks the store's
recorded scope and working-tree fingerprint first. A verified-current store
whose coverage fits the intent may be reused by human choice; otherwise a full
rescan replaces those nine files, while a focused scan merges the newly
analyzed area into them and preserves prior prose outside it. Verified-current
coverage is accumulated as a union; stale or unverifiable prior deep coverage
is retained as prose and demoted to shallow
(`reverse-engineering-timestamp.md` records when the last scan ran and what
it covered). Pre-scan source/store generations and a locked all-artifact
publication prevent a source change from being mislabeled current and prevent
concurrent focused scans from silently replacing each other. Intents therefore
read the newest scan of the repo, not the one
taken when their own record dir was created. When the learnings ritual is on,
the record dir gets the stage's own `memory.md` diary — created by the engine
when it emits the run-stage directive (see **Per-stage memory diary** below) — so an
`inception/reverse-engineering/`
directory can appear there, holding the diary and nothing else. Codekb writes
are audit-logged with a `codekb > <repo> > <name>` breadcrumb, so the
per-intent trail still records what changed and when.

**Team knowledge is not in the record dir.** It lives one level up, at the space
level — `aidlc/spaces/<space>/knowledge/` (a sibling of `intents/`) — so it
accumulates across every intent in the space rather than being trapped in one
intent's record. The engine creates it empty; the team adds free-form files
under an optional `aidlc-shared/` and per-agent subdirectories. See
[Knowledge](08-knowledge.md).

**Per-stage memory diary.** When the learnings ritual is on, each executed stage
also keeps a committed `memory.md` alongside its artifacts (e.g.
`<record>/inception/requirements-analysis/memory.md`). It is the
stage's observation diary — created by the engine from a template when it emits
the run-stage directive and maintained by the orchestrator during the stage, as
the stage's record of the agent's reasoning; nothing in it is offered to you as
something to keep. It is never hand-edited. See
[Rules and the Learning Loop](09-rules-and-the-learning-loop.md) for the
learning loop, which keeps the corrections you make.

**Code lives in sibling repos, not the record dir.** The `aidlc/` tree holds only
method, state, audit, and artifacts — never application code. Generated code lands
in the workspace's **code repos**: in the common single-repo case, the project dir
itself; in a multi-repo workspace, the sibling repo directories that are immediate
children of the workspace root (each with its own `.git`; a git submodule of a
project with code of its own is not one, so that project is the single-repo
case). An intent records the
repos it touches at creation - auto-discovered, or scoped with `--repos a,b` - in its
`intents.json` row (`repos: [...]`); Construction anchors each git operation to one
of them. An intent with no recorded `repos` is the single-repo default. See
[CLI Commands](12-cli-commands.md).

---

## Artifact Lifecycle

Artifacts flow through a predictable lifecycle from creation to consumption by downstream stages:

```mermaid
flowchart LR
    CREATE["Stage creates\nartifact"]
    REVIEW["Reviewed at\napproval gate"]
    COMMIT["Committed to\nversion control"]
    CONSUME["Consumed by\ndownstream stages"]
    VERIFY["Verified at\nphase boundary"]

    CREATE --> REVIEW --> COMMIT --> CONSUME --> VERIFY

    style CREATE fill:#e3f2fd,stroke:#2196f3,color:#000
    style REVIEW fill:#fff3e0,stroke:#ff9800,color:#000
    style VERIFY fill:#fce4ec,stroke:#e91e63,color:#000
```

<!-- Text fallback: Stage creates artifact, reviewed at approval gate, committed to version control, consumed by downstream stages, verified at phase boundary. -->

1. **Created** — The lead agent produces the artifact during stage execution and writes it to the appropriate subdirectory of the intent's record dir (with the space-level exceptions noted above: Reverse Engineering writes to the per-repo codekb store, team knowledge to `knowledge/`)
2. **Reviewed** — You review the artifact at the approval gate and either approve or request changes
3. **Committed** — After approval, the artifact is ready for version control (see git policy below)
4. **Consumed** — Downstream stages read the artifact as input (see the inputs table below)
5. **Verified** — Phase boundary verification checks confirm traceability across all artifacts in the phase

---

## Artifacts by Phase

### Initialization (stages 0.1-0.3)

| Stage | What it leaves | Notes |
|-------|-----------|-------|
| 0.1 Workspace Scaffold | The record dir: one folder per phase the plan runs, plus `verification/`, and the space's `knowledge/` | Deterministic (runs inside `aidlc-utility intent-create`) |
| 0.2 Workspace Detection | The scan behind `Project Type` and `Workspace State` in `aidlc-state.md`, and a `WORKSPACE_SCANNED` audit row | Deterministic rule-based scanner |
| 0.3 State Init | The full `aidlc-state.md` | Deterministic |

None of the three writes a document of its own, so `initialization/` stays empty.

The welcome message is rendered at session start via `companyAnnouncements` in `settings.json` — it is not a stage and produces no artifact.

### Ideation (stages 1.1-1.7)

| Stage | Key Artifacts | Condition |
|-------|--------------|-----------|
| 1.1 Intent Capture | `intent-capture-questions.md` (source register and confirmed answers), `intent-statement.md`, `stakeholder-map.md` (inline source tags and mandatory assumptions sections) | Always |
| 1.2 Market Research | `competitive-analysis.md`, `build-vs-buy.md` | Conditional |
| 1.3 Feasibility | `feasibility-assessment.md`, `constraint-register.md`, `raid-log.md` | Conditional |
| 1.4 Scope Definition | `scope-document.md`, `intent-backlog.md` | Always |
| 1.5 Team Formation | `team-assessment.md`, `mob-composition.md` | Conditional |
| 1.6 Rough Mockups | `wireframes.md`, `user-flow.md` | Conditional |
| 1.7 Approval & Handoff | `initiative-brief.md`, `decision-log.md` | Always |

### Inception (stages 2.1-2.9)

| Stage | Key Artifacts | Condition |
|-------|--------------|-----------|
| 2.1 Reverse Engineering | 9 files including `architecture.md`, `code-structure.md`, `technology-stack.md` (written to the space-level `aidlc/spaces/<active-space>/codekb/<repo>/` — one shared store per repo, reused when verified current, replaced by a full rescan, or cumulatively extended by a focused scan; only the stage's `memory.md` diary lands in the intent record, when the learnings ritual is on) | Brownfield only |
| 2.2 Practices Discovery | `team-practices.md`, `discovered-rules.md`, `evidence.md`, `practices-discovery-timestamp.md`, plus quality/developer/devsecops contribution files (promoted to `aidlc/spaces/<active-space>/memory/team.md` and `project.md` after approval) | Conditional |
| 2.3 Requirements Analysis | `requirements.md` | Always |
| 2.4 User Stories | `stories.md`, `personas.md` | User-facing features |
| 2.5 Refined Mockups | `mockups.md`, `interaction-spec.md`, `accessibility-checklist.md` | UI projects |
| 2.6 Domain Design | `components.md` (consolidated component catalogue), `decisions.md` (ADR log) | When new components needed |
| 2.7 Units Generation | `unit-of-work.md`, `unit-of-work-dependency.md`, `unit-of-work-story-map.md` | Always |
| 2.8 Contract Design | `contract-summary.md` (inter-unit contracts and public or external APIs) | More than one unit, or a unit with an API used outside the system |
| 2.9 Delivery Planning | `bolt-plan.md`, `team-allocation.md`, `risk-and-sequencing-rationale.md`, `external-dependency-map.md` | Always |

### Construction (stages 3.1-3.7)

Stages 3.1-3.5 repeat per unit of work. Artifacts go in `construction/{unit-name}/{stage-name}/`. Stages 3.6-3.7 run once after all units.

The four design stages (3.1-3.4) prune their artifacts to each unit's **kind** (tagged in 2.7's edge block: `service`, `spec`, `ui`, `packaging`, or `library`). A `spec` unit owes no scalability doc, a `packaging` unit no functional spec; a unit left untagged receives the full matrix below. Which artifact applies to which kind is stage frontmatter data (`produces_kinds`, see [Stage definition](../reference/15-stage-definition.md)). A unit for which none of a stage's artifacts apply is complete for that stage with zero files.

| Stage | Key Artifacts | Condition |
|-------|--------------|-----------|
| 3.1 Functional Design | `entities.md`, `rules.md`, `functional-spec.md` | Per plan, per unit (by kind) |
| 3.2 NFR Requirements | `security-requirements.md`, `performance-requirements.md` | Per plan, per unit (by kind) |
| 3.2 NFR Requirements | `observability-requirements.md` | Per plan, service units only |
| 3.3 NFR Design | `security-design.md`, `performance-design.md` | Per plan, per unit (by kind) |
| 3.3 NFR Design | `observability-design.md` | Per plan, service units only |
| 3.4 Infrastructure Design | `infrastructure-specification.md`, `monitoring-design.md`, `cicd-pipeline.md` | Per plan, per unit (by kind) |
| 3.5 Code Generation | `code-generation-plan.md`, `code-generation-questions.md`, `unit-test-instructions.md`, `code-summary.md`, `traceability.json`, plus engine-required `source-manifest.json` (code goes to workspace root) | Always, per unit |
| 3.6 Build and Test | `build-instructions.md`, `test-results.md` | Always, after all units |
| 3.7 CI Pipeline | `ci-config.md`, `quality-gates.md` | Conditional, after all units |

### Operation (stages 4.1-4.7)

| Stage | Key Artifacts | Condition |
|-------|--------------|-----------|
| 4.1 Deployment Pipeline | `cd-config.md`, `deployment-strategy.md`, `rollback-runbook.md` | Conditional |
| 4.2 Environment Provisioning | `environment-inventory.md`, `validation-report.md` | Conditional |
| 4.3 Deployment Execution | `deployment-log.md`, `smoke-test-results.md` | Conditional |
| 4.4 Observability Setup | `dashboards.md`, `alarms.md`, `slo-config.md` | Conditional |
| 4.5 Incident Response | `runbooks.md`, `incident-plan.md`, `escalation-matrix.md` | Conditional |
| 4.6 Performance Validation | `load-test-plan.md`, `nfr-validation-matrix.md` | Conditional |
| 4.7 Feedback & Optimization | `slo-report.md`, `cost-analysis.md`, `feedback-loop.md` | Conditional |

---

## Question Files

Every stage that collects user input produces a co-located question file named `{stage-name}-questions.md`. Questions use lettered options (A-E, or A-D on Claude Code and A-C on Codex, whose question boxes show four and three) plus a mandatory `X. Other (please specify)` option, with `[Answer]:` tags for recording responses. In a file the agent creates, each ordinary question's heading names who would usually answer it (`## Q3. [Developer] ...`), and each person's questions are kept together unless one has to wait for another person's answer. A question added later goes at the end. Confirmation, change-request and approval sections carry no label. An existing file keeps its questions as they were, unless you ask to redo the stage from scratch, which replaces it with a new one.

You choose how to answer at each stage:

| Mode | How it works |
|------|-------------|
| **Guide me** | The agent asks the questions here, in batches (Claude Code shows up to four at a time) |
| **I'll edit the file** | Edit the question file directly, then tell the agent you are done |
| **Chat** | Freeform conversation; decisions are extracted and written to the file |

You can also leave the questions to the agent for the later stages too: say so in your own words, and it chooses the recommended answers at each later stage and tells you what it chose.

Later stages reuse the way you chose, and you can switch mid-stage. The question file is always the source of truth. See [Interaction Modes](07-interaction-modes.md).

---

## What to Commit vs. Gitignore

The shipped `.gitignore` encodes this split: the shared work (method, registry,
state, audit, artifacts) is committed; per-user session cursors, your own
settings, and machine-local derived state are ignored.

| Commit | Gitignore |
|--------|-----------|
| `aidlc-state.md` | `aidlc/active-space`, `intents/active-intent` (per-user cursors) |
| `audit/*.md` (per-clone shards) | `.aidlc-engine/` (framework state) |
| All stage artifacts | `runtime-graph.json` (re-derivable from the audit shards) |
| `verification/` phase check results | `aidlc/.aidlc-engine/clone-id` (names this clone's shard; must stay machine-local) |
| Space-level `aidlc/spaces/<space>/knowledge/` team knowledge files | `aidlc/.aidlc-engine/sessions/` (per-session UUID stamps, workflow bindings, PID ancestry map) |
| Per-stage `memory.md` diaries; space `memory/` layer | `.aidlc-engine/hooks-health/`, `.aidlc-engine/sensors/` (heartbeats, advisory findings) |
| Each reviewed stage's `reviews/` copies | `.claude/settings.local.json`, `aidlc.settings.local.json` (your own settings) |
| `run-report/<clone-id>.md` (each clone's cost report) and `usage/<clone-id>.json` (each clone's usage share), with a `-<unit>` suffix for a team Unit's | `run-report.md` (the whole run's cost report, rebuilt from the shares) and `aidlc/.aidlc-engine/sessions/usage-ledger.json` (this machine's live usage ledger, inside the ignored `aidlc/.aidlc-engine/sessions/`) |
| `repos.json` (the workspace's repos and where they live) | `aidlc/repos.local.json` (where your own clones of them live) |
| A Unit's build: `approved-inputs.md` (what it was approved with by the lead) and `aidlc-intent.json` (its registry entry, kept in its own folder) | |
| | `aidlc/.aidlc-engine/active-memory/` (the engine's copy of the active space's `memory/` that every harness include reads; written at session start and on a space switch, so a switch changes no tracked file; each copied file starts with a comment naming the file to edit, and an edit made in the copy is replaced at the next refresh) |
| | `aidlc/.aidlc-engine/request-text/` (a request the agent wrote to a file for the engine to read; removed once the command goes ahead, left there when it did not) |
| | `.aidlc/worktree-meta.json`, `.aidlc/base-source-listing.tsv` (the metadata inside a side-by-side Unit's checkout; machine-local, and never carried by a Unit's landing) |

---

## Inputs and Dependencies

Each stage reads artifacts from prior stages as input. Key dependency chains:

- **Intent Capture** artifacts flow into Market Research, Feasibility, Scope Definition, and Rough Mockups
- **Requirements Analysis** artifacts flow into User Stories, Domain Design, and all Construction stages
- **Domain Design** and **Units Generation** artifacts flow into all per-unit Construction stages
- **All Construction artifacts** flow into Build and Test and CI Pipeline
- **Infrastructure Design** artifacts flow into Operation stages

Each stage's own inputs are listed on its phase page in the Developer Reference: [Initialization](../reference/04-stages/initialization.md), [Ideation](../reference/04-stages/ideation.md), [Inception](../reference/04-stages/inception.md), [Construction](../reference/04-stages/construction.md), and [Operation](../reference/04-stages/operation.md).

---

## Phase Boundary Verification

Three stages end their phase with a traceability check and write it to `verification/`. A plan that skips the stage gets no check for that phase (`mvp`, for example, skips Approval and Handoff):

| Check File | Written by | What it validates |
|-----------|-----------|-------------------|
| `phase-check-ideation.md` | 1.7 Approval and Handoff | Intent to scope to intent backlog consistency |
| `phase-check-inception.md` | 2.9 Delivery Planning | Requirements to stories to architecture alignment |
| `phase-check-construction.md` | 3.7 CI Pipeline | All units built and tested, CI configured |

---

## Next Steps

- [State Tracking and Audit Trail](10-state-and-audit.md) — State file and audit trail details
- [How a Stage Runs](04-phases-and-stages.md) — Stage execution and artifact production
- [Glossary](glossary.md) — Definitions for artifact, phase boundary verification, question file
