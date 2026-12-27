---
slug: ci-pipeline
name: CI Pipeline
phase: construction
execution: CONDITIONAL
condition: Execute when CI pipeline needs creation or significant modification. Skip if CI already exists and is adequate.
lead_agent: aidlc-pipeline-deploy-agent
support_agents: []
mode: inline
summary_confirmation: required
produces:
  - ci-config
  - quality-gates
  - ci-pipeline-questions
consumes:
  - artifact: code-summary
    required: true
  - artifact: build-and-test-summary
    required: true
  - artifact: build-test-results
    required: true
  - artifact: infrastructure-specification
    required: false
  - artifact: monitoring-design
    required: false
  - artifact: cicd-pipeline
    required: false
requires_stage:
  - build-and-test
sensors:
  - required-sections
  - upstream-coverage
  - linter
  - type-check
scopes:
  - enterprise
  - feature
  - mvp
  - infra
  - workshop
inputs: Code generation output from code-generation stage, build/test results from build-and-test stage
outputs: ci-config.md, quality-gates.md, ci-pipeline-questions.md (under this stage's record dir, engine-resolved)
---

# CI Pipeline

## Steps

### Step 1: Load Prior Context

- Read build/test results from `<record>/construction/build-and-test/` (if exists)
- Read code summary from `<record>/construction/*/code-generation/` for all Units or `<record>/construction/code-generation/` without Units (if exists)
- Read infrastructure design from `<record>/construction/*/infrastructure-design/` for all Units or `<record>/construction/infrastructure-design/` without Units (if exists)
- Read existing CI configuration in the repository

When code-generation or build-and-test did not run for this intent (a stage the person skipped), their inputs are absent: base the pipeline stages on the workspace's existing build/test setup (detected from the repo itself) instead — never invent the content of a missing artifact.

### Step 2: Generate Clarifying Questions

Create `<record>/construction/ci-pipeline/ci-pipeline-questions.md` with questions:
- What CI tool is in use (CodePipeline, CodeBuild, GitHub Actions, Jenkins)?
- What is the branch strategy?
- What quality gates are required before merge?
- What artifact repositories are used (ECR, CodeArtifact, S3)?

Follow stage-protocol.md question flow.

### Step 3: Collect and Analyze Answers

Validate CI choices against existing infrastructure and team capabilities.

### Step 4: Generate Artifacts

Create CI pipeline configuration (buildspec.yml, workflow YAML, or equivalent), quality gate definitions, and artifact repository configuration.

### Step 5: Phase Boundary Verification

Run Construction → Operation verification check:
- Read
  `<record>/construction/build-and-test/cross-unit-traceability.md`.
- Confirm all Units built and tested, all code-generation tables have no
  unresolved findings, and the cross-Unit FR/NFR/AC gate passed.
- Confirm the CI quality gates enforce the build and test commands recorded by
  Build and Test.
- Write the boundary verdict to
  `<record>/verification/phase-check-construction.md`.

If any traceability file is missing or any unresolved finding remains, stop
the Construction → Operation transition and revisit the owning stage.

### Step 6: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage ci-pipeline --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never perform one in prose, and never narrate this bookkeeping to the user.

### Step 7: Present Completion & Request Approval

Completion emoji: :gear:
Review path: `<record>/construction/ci-pipeline/`
Standard 2-option approval (Approve / Request Changes).

## Sensors

This stage's outputs are markdown design artefacts under `<record>/construction/ci-pipeline/`. Some sections include code samples that the code-shape sensors can also flag.

Imports: `required-sections`, `upstream-coverage`, `linter`, `type-check`.

Upstream targets: `code-summary`, `build-and-test-summary`, `build-test-results`.

`linter` and `type-check` inspect matching TypeScript/JavaScript snippets in
the design outputs.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
