---
slug: code-review
name: Code Review
phase: construction
execution: ALWAYS
condition: Always executes for every unit after its Code Generation, in the scopes that list it (enterprise and feature). Any other piece of work adds it with `/aidlc --add code-review`.
lead_agent: aidlc-code-reviewer-agent
support_agents: []
mode: inline
reviewer: aidlc-code-reviewer-agent
review_artifact: code-review
review_class: advisory
for_each: unit-of-work
produces:
  - code-review
consumes:
  - artifact: code-generation-plan
    required: true
  - artifact: unit-test-instructions
    required: true
  - artifact: code-summary
    required: true
  - artifact: requirements
    required: true
  - artifact: unit-of-work
    required: false
  - artifact: functional-spec
    required: false
  - artifact: rules
    required: false
  - artifact: contract-summary
    required: false
  - artifact: security-design
    required: false
  - artifact: performance-design
    required: false
requires_stage:
  - code-generation
sensors:
  - required-sections
scopes:
  - enterprise
  - feature
inputs: the Unit's source as Code Generation's source-manifest.json claims it, the approved code-generation plan and test instructions, and the agreed upstream artifacts
outputs: code-review.md (under this stage's per-unit record dir, engine-resolved); the engine keeps the review pass as its review record, with a readable copy under reviews/
---

# Code Review

## Steps

### Critical Rules

- This stage reviews the Unit's SOURCE before Build and Test, the way a pull request is reviewed before it merges. The code reviewer never writes application source, tests, or another stage's documents. The review is one advisory pass: its findings go to the person at the approval, and a change they ask for there is made by the developer (Step 6).
- The review covers the paths Code Generation claimed for this Unit in `<record>/construction/<directive.unit>/code-generation/source-manifest.json`. Zero-Unit work (no `directive.unit`) has no manifest: the review covers the files `<record>/construction/code-generation/code-summary.md` lists as created or changed. When Code Generation was skipped and this stage was kept (the person wrote the code and asked for its review), there is neither: ask the person once which files to review, and review those.
- Your own points before the gate (`stage-protocol-reviewer.md`, step 3) are only ever in `code-review.md` here. A finding in the source or the tests is never yours to fix: it goes to the person at the approval.
- Run checks with the project's own configured tools only. Never install a tool or a dependency. The complete build and the integration and end-to-end suites belong to Build and Test.
- A NOT-READY review is shown at the approval with its open findings, and the person decides: Approve takes the Unit on as it is, Request Changes sends their words to the developer.

### Step 1: Read the Change

For every later path in this stage, set `<code-review-record>` from the directive exactly once:

- `directive.unit` present: `<record>/construction/<directive.unit>/code-review/`
- `directive.unit` absent: `<record>/construction/code-review/`

Read the Unit's `source-manifest.json` (or, with no Unit, the file list in `code-summary.md`; or the files the person named), the approved `code-generation-plan.md`, `unit-test-instructions.md`, `code-summary.md` and `traceability.json`, and the upstream artifacts in `directive.consumes`. Read each claimed source path.

### Step 2: Run the Checks

Run, on the claimed paths, the Unit's targeted test command from `unit-test-instructions.md`, then the formatter in check-only mode, the linter, the type checker, coverage and the secret scanner where the project already has them configured. Record each check's command and result; a check the project does not have is recorded as skipped with the reason.

### Step 3: Write the Review Dossier

Write `<code-review-record>/code-review.md` with these sections:

- `## Scope`: the claimed source paths, and the upstream artifacts the change is checked against.
- `## Checks`: a table of each check, its exact command, and PASS, FAIL or SKIPPED with the reason.
- `## Summary`: two or three sentences on what the change does and what the checks found.

The dossier records facts. The verdict and findings are the review's (Step 4), never the dossier's.

### Step 4: Review

Run the review as `stage-protocol-reviewer.md` §12a says. Pass the reviewer the claimed source paths and `code-review.md` with the other inputs it names. The reviewer reads the `## Checks` table there instead of running the checks again, and re-runs only a check a finding needs. The reviewer writes the findings and the READY or NOT-READY verdict; the engine keeps the pass as its review record, with stable finding IDs, and a readable copy under `<code-review-record>/reviews/`.

The review is advisory: one pass, whatever its verdict. Nothing in the source or tests is fixed between the review and the approval; its open findings go to the person there.

### Step 5: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage code-review --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never perform one in prose, and never narrate this bookkeeping to the user.

### Step 6: Completion

Present completion message and approval gate:

```
# :mag: Code Review Complete — {unit-name}
```

Say the verdict, the checks that ran, and every finding still open, quoted as the review recorded it (minor findings included), then:

```
**Review:** `<code-review-record>code-review.md`
```

Approval gate: strictly 2-option (Approve / Request Changes). The code reviewer never makes the change the person asks for. On Request Changes, dispatch `aidlc-developer-agent` with the person's words: it changes the source and tests at the paths this Unit already claims, and leaves Code Generation's approved documents as they are. Then re-run Step 2, refresh `code-review.md` (its `## Checks`, and a `## Repairs` section naming each file the change touched), and request a fresh review pass. On a Unit-major walk the Unit's own checkpoint is this approval, and its Request Changes goes back to Code Generation's developer.

## Sensors

This stage's output is a markdown dossier under `<code-review-record>`.

Imports: `required-sections`.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
