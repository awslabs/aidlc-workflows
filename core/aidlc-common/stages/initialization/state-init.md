---
slug: state-init
name: State Initialization
phase: initialization
execution: ALWAYS
condition: Creates full populated state file and determines routing — auto-proceeds
lead_agent: orchestrator
support_agents: []
mode: inline
produces: []
consumes: []
requires_stage:
  - workspace-detection
sensors: []
scopes:
  - enterprise
  - feature
  - mvp
  - poc
  - bugfix
  - refactor
  - infra
  - security-patch
  - classic
  - workshop
  - express
inputs: workspace classification from workspace-detection, scope from orchestrator
outputs: <record>/aidlc-state.md (full populated version, engine-resolved)
---

# State Initialization

Runs deterministically inside `aidlc-utility init`. Kept as reference for state-file contract.

## Steps

### Step 1: Update State

1. Update `<record>/aidlc-state.md`: set `Current Stage` to `initializing state`
2. Mark state-init as `[-]` in progress

### Step 2: Create Full State File

Read the state contract from `{{HARNESS_DIR}}/knowledge/aidlc-shared/state-template.md`.
Overwrite `<record>/aidlc-state.md` with the full populated version generated
from the compiled stage graph and scope grid:
- Project description: persist the exact text in
  `<record>/project-description.json` as one JSON string; write only a safe
  single-line preview to the state `Project` field
- Project type (greenfield/brownfield from workspace-detection)
- Workspace state (languages, frameworks, build system from workspace-detection)
- Start date: the time `{{INVOKE}} engine now` prints
- Scope configuration (stages to execute/skip per scope routing)
- Full stage progress checkboxes (all stages, with INITIALIZATION stages marked [x] for workspace-scaffold, workspace-detection)
- Mark state-init as `[-]` in progress
- Total Stages: count EXECUTE stages only (not SKIP). Authoritative counts come
  from the compiled scope grid (`{{HARNESS_DIR}}/tools/data/scope-grid.json`),
  transposed from each stage's `scopes:` frontmatter. Run
  `{{INVOKE}} engine gen scope-table` for the live scope
  counts and `{{INVOKE}} engine gen stage-table` for the
  live compiled stage list.
- Completed: set to number of completed INITIALIZATION stages (typically 3)
- In Progress: set to first post-initialization stage name
- Active Agent: set to lead agent of the first post-initialization stage (from Stage Graph)

### Step 3: Determine Routing

The first post-initialization stage is the first stage after Initialization,
in stage order, that the work's plan runs (the scope's row in the compiled
scope grid, or the plan composed for the work), with reverse-engineering
skipped on a greenfield project; when the plan runs none, it is
intent-capture. On a shipped scope's own row that is intent-capture where the
scope runs Ideation, and a stage in Inception otherwise.

Update aidlc-state.md with the routing decision:
- Set `Stages to Execute` and `Stages to Skip` from the work's plan + project type
- Mark reverse-engineering as SKIP for greenfield projects

### Step 4: Finalize State

**If invoked from `--init`:**
- Set Lifecycle Phase to READY
- Set Current Stage to `workspace initialized — run /aidlc [scope] to start`
- Do NOT continue to the Ideation phase

**If invoked from workflow start:**
- Set Lifecycle Phase to the phase of the first post-initialization stage
- Set Current Stage to the first post-initialization stage

### Step 5: Update State and Audit

1. Mark state-init as `[x]` completed in `<record>/aidlc-state.md`
2. The engine records WORKSPACE_INITIALISED in the audit trail, with the project type and tech stack summary; never append it yourself

### Step 6: Auto-Proceed

This stage has NO approval gate — it auto-proceeds to the first post-initialization stage (or stops if invoked from --init).

## Sensors

This stage writes `<record>/aidlc-state.md` deterministically through
`aidlc-state.ts`. The state file is a structured manifest, not the kind
of free-form artefact the markdown-shape sensors target — so the
frontmatter `sensors:` list is empty.

Imports: none.

A future state-shape check should be a dedicated manifest imported here.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
