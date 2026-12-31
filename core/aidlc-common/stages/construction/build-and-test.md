---
slug: build-and-test
name: Build and Test
phase: construction
execution: ALWAYS
condition: Always executes once after all per-unit stages are finished.
lead_agent: aidlc-quality-agent
support_agents:
  - aidlc-devsecops-agent
mode: inline
produces:
  - build-instructions
  - build-and-test-summary
  - build-test-results
  - cross-unit-traceability
optional_produces:
  - integration-test-instructions
  - performance-test-instructions
  - security-test-instructions
consumes:
  - artifact: code-generation-plan
    required: true
  - artifact: unit-test-instructions
    required: true
  - artifact: code-summary
    required: true
  - artifact: code-review
    required: false
  - artifact: mockups
    required: false
  - artifact: interaction-spec
    required: false
  - artifact: design-system-mapping
    required: false
  - artifact: accessibility-checklist
    required: false
requires_stage:
  - code-generation
  - code-review
sensors:
  - required-sections
  - upstream-coverage
  - type-check
scopes:
  - enterprise
  - feature
  - mvp
  - poc
  - bugfix
  - refactor
  - security-patch
  - infra
  - classic
  - workshop
  - express
inputs: ALL code generation outputs across all units
outputs: "build-instructions.md, build-and-test-summary.md, test-results.md, cross-unit-traceability.md, CONDITIONAL: integration-test-instructions.md (Standard and above), performance-test-instructions.md and security-test-instructions.md (Comprehensive, when that NFR kind exists) (under this stage's record dir, engine-resolved)"
---

# Build and Test

## Steps

### Step 1: Analyze Testing Requirements

Read code generation outputs across all units from
`<record>/construction/*/code-generation/code-summary.md` and per-unit test
instructions from
`<record>/construction/*/code-generation/unit-test-instructions.md`. For a
zero-Unit scope such as `express` or `infra`, read the stage-level equivalents
under `<record>/construction/code-generation/`.

Build a source-complete inventory of every measurable quality target before
generating instructions. Read all applicable stage-level and per-unit sources:

- every artifact under `nfr-requirements/`
- every artifact under `nfr-design/`
- the approved `mockups.md`, `interaction-spec.md`, `design-system-mapping.md`,
  and `accessibility-checklist.md` under `<record>/inception/refined-mockups/`
  when they exist, to test what they decided where a test fits. Their `UX`
  decisions and accessibility checks are not targets in this inventory: Step
  10's coverage lines report each decision built or not built, and Step 12
  names every decision and every measurable accessibility check no test
  exercised, so neither is silently dropped and neither is a failure here.
- every current `## Testing Contract` in `code-generation-plan.md`, including
  postapproval edits permitted by Code Generation Step 3's lowered-fence rule;
  do not describe those edits as human-approved.
  A CI obligation (the contract's "Run the selected tests in CI before merge."
  line, or a memory note's "CI execution before merge") applies only when the
  plan runs CI Pipeline: `aidlc-state.md` lists `ci-pipeline` as an `EXECUTE`
  stage whose checkbox is not `[S]`. When the plan does not run it, record that
  target `N/A` with the reason "the plan runs no CI Pipeline": it is not
  applicable, so it is never `Unverified` and never a failure. While CI
  Pipeline is still ahead (its checkbox is `[ ]`), the target is CI Pipeline's
  to meet: record Owning Stage `ci-pipeline`, Verdict `N/A`, and the reason "CI
  Pipeline, later in this plan, sets up CI to run these tests before merge".
  It is never `Unverified` and never a failure here.

For each target, record a stable target ID (derive one from the source path and
section when the source has none), source path/section, expected value, the
check or instruction file that will produce its actual value, and the later
validation stage that owns it when Build and Test cannot execute it locally.
Catalog all required test types from this inventory.

### Step 2: Generate Build Instructions

Create `<record>/construction/build-and-test/build-instructions.md`:
- Dependency installation steps
- Environment setup (env vars, config files, local services)
- Build commands (compile, bundle, transpile)
- Build verification steps
- For infrastructure-as-code, the static checks for each changed IaC root or
  app: format and validation (for example `terraform fmt -check` and
  `terraform validate`, `cdk synth`, `cfn-lint`), plus any policy-as-code
  rules the project runs
- Troubleshooting common build issues

### Step 3-7: Generate Test Instructions (Strategy-Aware)

Consult the active test strategy from `aidlc-state.md` → `**Test Strategy**`, or the run-stage's `test_strategy` when an isolated run carries one (see stage-protocol.md §8 "Test Strategy"). Generate additional test instruction files based on the strategy level:

**Minimal strategy** — generate no additional test instruction files. Unit
tests are covered per-unit by Code Generation.

**Standard strategy** — generate:
- `integration-test-instructions.md`: Key boundary tests, cross-unit interaction

**Comprehensive strategy** — generate all applicable:
- `integration-test-instructions.md`: Cross-unit interaction, external dependency handling
- `performance-test-instructions.md` (IF NFR performance requirements exist): Load testing, benchmarks, regression detection
- `security-test-instructions.md` (IF NFR security requirements exist): SAST/DAST, auth testing, injection testing
- Additional types as applicable (contract tests, E2E, accessibility) — create specifically named files

All files go in `<record>/construction/build-and-test/`.

Each instruction file should include:
- Test framework setup and configuration
- How to run the tests (commands, flags, filters)
- Expected coverage targets appropriate to the strategy level
- Test data management and environment setup

These three instruction files are declared under `optional_produces`, because a
Minimal run writes none of them and a Standard run writes only the integration
one; only the build instructions, the summary, the results and the cross-unit
traceability are always written.

These are soft guidelines — the LLM can generate additional test types at any strategy level if context demands it (e.g., a Minimal security-patch may still warrant security test instructions).

### Step 8: Generate Build and Test Summary

Create `<record>/construction/build-and-test/build-and-test-summary.md`:
- Overall build status and prerequisites
- Test type inventory (which test types were generated)
- Coverage expectations for the project and each Unit
- A `## Target Verification Matrix` with one row per target and these columns:
  Target ID, Source, Expected, Actual, Evidence, Owning Stage, Verdict
- Each applicable target begins with Actual and Evidence `Pending`, and Verdict
  `Pending`. `N/A` is valid only when the source inventory found no applicable
  measurable target (then write one explanatory `N/A` row), or for a target the
  plan makes inapplicable here, as Step 1 says for the CI obligation of a plan
  that runs no CI Pipeline or has it still ahead. An applicable target may never
  use `N/A`.
- Readiness assessment (build-ready, test-ready, deployment-ready)
- Known limitations or outstanding items

### Step 9: Execute Build and Tests

Attempt to execute the build and test commands documented in the instruction files:

1. **Build**: Run the build commands from `build-instructions.md` via Bash. Capture output.
2. **Unit tests**: Collect the run commands from both the stage-level
   `<record>/construction/code-generation/unit-test-instructions.md` file (when
   present, including Express) and all per-unit
   `<record>/construction/*/code-generation/unit-test-instructions.md` files.
   Deduplicate identical commands and run each distinct command ONCE via Bash.
   Per-unit commands should already be scoped to their Unit. A stage-level or
   malformed per-unit file may carry a project-wide command; run that command
   once, never N times. Capture and report stage-level/per-unit pass/fail
   results without double counting.
   When a coverage floor is set for the whole project (by the Testing
   Contract, a team rule, or a threshold in the project's coverage
   configuration for all measured source), run the project's full-suite
   coverage command once on the assembled project with its own
   coverage configuration (an identical command already run in this step in
   the same repository counts), and record its command, exit code and report
   in `test-results.md`.
   In a multi-repo intent, run it once in each repository the floor applies
   to, with that repository's own command and coverage configuration, and
   name the repository in the row's Evidence. That run, never a unit-scoped
   one, is the Evidence for a project-wide coverage-floor row in the Target
   Verification Matrix, and one repository's run is never the Evidence for
   another repository's floor. A unit-scoped command whose output shows all
   of its selected tests passed and the threshold of a floor set for the
   whole project (one that applies to all measured source, even when the
   runner checks it file by file) as the only cause of its non-zero exit
   counts as passed, from a new or an already-approved instructions file:
   record its exit code and this reason in `test-results.md`. That applies
   only when that exit stopped no later step of the command: when a step after
   it did not run because of it (one chained, such as `… && <lint>`, one in a
   script or lifecycle hook the command calls, or a later task or phase of a
   build tool; tell from the scripts, hooks and task or phase definitions the
   command runs and from its output), the command is not exempt and its
   non-zero exit is a failed command.
   Any other non-zero exit (a failed or errored test, a threshold set for one
   path or Unit), or output that does not show both, is a failed command. A
   coverage target set for one Unit needs its own check on that Unit's scope
   and its own evidence; a passing full-suite run does not make it `Met`.
3. **Integration tests** (if applicable): Run integration test commands. Capture results.
4. **Other applicable checks**: Run every applicable command from performance,
   security, contract, E2E, accessibility, and other generated instruction
   files. A check may be deferred only when it requires a deployed or
   production-like environment AND the current execution plan contains a later
   validation stage that explicitly owns that check (for example,
   `performance-validation`). Record the owning stage and expected evidence
   path. A deferred target remains `Unverified` and cannot contribute to a
   successful stage result. If no later owning stage is scheduled, the target
   is `Unverified`, not deferred successfully.
   For infrastructure-as-code, a preview of the change against real
   environments (`terraform plan`, `cdk diff`, a CloudFormation change set) is
   such a check when it needs cloud credentials or remote state: Environment
   Provisioning owns it when the plan runs that stage. Never apply or deploy
   from this stage.
5. **Finalize and report results**: Create or update
   `<record>/construction/build-and-test/test-results.md` and the Build and Test
   Summary on every exit path, including loop-back, halt-and-ask, abort, and
   accepted failure, with:
   - Build status (success/failure + output)
   - Test results (total, passed, failed, skipped)
   - Failure details (test name, assertion, stack trace)
   - Coverage report (if test framework supports it)
   - The finalized Target Verification Matrix: actual value, evidence path or
     command output, owning stage, and exactly one final verdict per applicable
     target: `Met`, `Not Met`, or `Unverified`. `Pending` is allowed only while
     Step 8 is being prepared; no `Pending` verdict may remain when Step 9
     exits.
   - Wherever this stage reports browser behavior as tested (a matrix row,
     a `cross-unit-traceability.md` entry, the summary, or the readiness
     assessment), name where the check ran: Node, a DOM emulator (jsdom,
     Happy DOM), or a real browser engine (for example Chromium driven by
     Playwright). Tests in Node or a DOM emulator, including an
     assembled-bundle journey, are integration evidence: they cannot show
     native browser behavior such as calling `fetch` without its `window`
     receiver, so never call them browser or end-to-end evidence. Only a run
     in a real browser engine makes a target that requires behavior in a
     browser `Met`; without one, including when no browser can launch here,
     that target is `Unverified`.
   - `## Loop-Back Log` (only when the failure ladder's rung 3 or 4 fires a
     loop-back): one `### Loop-back N — <ISO timestamp>` entry per attempt,
     carrying Diagnosis / Root-cause stage / Planned fix / Estimated impact. This section
     is APPEND-ONLY and must survive re-runs of this stage (choose Modify,
     never Redo, on loop-back re-entry — Redo would erase the ledger).

**Failure predicate**: Build and Test has failed when any build or test command
fails OR any applicable target is `Not Met` or `Unverified`. One exception: a
browser target whose only gap is that no real browser engine ran it is said at
the approval gate (Step 12), not handled as a failure. Before entering
failure handling, finalize the matrix and summary with all evidence available
on that exit path. Weakening, relaxing, lowering, or disabling a defined
quality target is never an acceptable fix.

**On failure**: Run the same failure-escalation ladder for command failures,
`Not Met` targets, and `Unverified` targets:

1. **In-stage fix (max 2 attempts)** — for root causes inside this stage's own
   remit (test config, build scripts, environment setup, or an executable target
   check): read the failure evidence, identify the failing configuration or
   scaffolding, apply the fix, re-run the failing step, and refresh the target
   matrix.
2. **Classify and estimate impact** — when in-stage attempts are exhausted OR the
   diagnosis points upstream: decide whether the root cause lies in the
   generated source or test code — regardless of defect size — or an approach
   chosen at code-generation (library/version, container image, instance type,
   algorithm, flag). If so, look for an identifiable fix in a swappable
   dimension (newer image, driver, wheel index, a CLI flag) and ESTIMATE ITS
   IMPACT — effort, financial cost, risk. Never declare a feasible path out of
   scope on an IMPACT-UNESTIMATED effort assumption.
3. **Autonomous bounded loop-back** — if `Construction Autonomy Mode:
   autonomous` (in aidlc-state.md), an impact-estimated fix exists, and fewer than
   3 entries exist under `## Loop-Back Log` in test-results.md: follow the
   loop-back protocol module
   (`aidlc-common/protocols/stage-protocol-loopback.md`),
   "Build-and-Test failure loop-back". Record the diagnosis +
   impact-estimated fix plan, then reopen code-generation for the unit(s) the
   fix names (every unit only when the cause spans them all) and replay
   forward through its settlement-aware route. Do NOT present this stage's
   approval gate on the failed run.
4. **Halt-and-ask** — if the mode is gated (or unset), the 3-loop-back bound
   is exhausted, or no identifiable fix exists: log the failure in
   test-results.md and present the impact-estimated halt-and-ask question
   defined in the loop-back protocol module
   (`aidlc-common/protocols/stage-protocol-loopback.md`),
   "Build-and-Test failure loop-back", listing every candidate fix WITH ITS
   ESTIMATED IMPACT. Giving up is the human's decision to make, never the
   agent's. When rung 2 found no identifiable fix at all, present that
   section's no-fix variant instead — it drops the "Retry with fix" option
   entirely rather than inventing a fix to retry with.

**Loop-back replay invariant** (loop-back protocol module,
`aidlc-common/protocols/stage-protocol-loopback.md`): artifact-only
code-generation workflows may
settle directly to the all-covered gate, while sticky receipt-mode workflows
re-emit per-unit work. Both routes apply the planned fix and deterministic
Modify/Keep decisions before the gate, then record a fresh current-attempt
review for every reopened code-generation unit; the reopen invalidates those
units' prior reviews and approval fails without replacements. Units the fix
does not name keep their work and approvals. Under unit-major
iteration the replay uses the serial per-unit walk, never the autonomous swarm.

**Single-stage runs**: in a `--single` run (`/aidlc --stage build-and-test
--single`) rungs 3-4 never execute a jump — there is no main-workflow position
to move. Stop at rung 2, log the diagnosis + impact-estimated options in
test-results.md, and present them in this run's isolated-run summary.

**On success**: Only when every executed command passed AND every applicable
target is `Met` (or the inventory has the single explanatory `N/A` row), update
the Build and Test Summary with a successful readiness result.

### Step 10: Cross-Unit Final Coverage Gate

This is a stage-level gate, not the Construction phase boundary. Run
`{{INVOKE}} engine sensor-traceability --stage build-and-test`: it prints every
requirement, acceptance criterion, and owed `UX` experience decision this run
traced, whether it is built or marked `N/A` with its reason, and the Units and
files that build it. Write
`<record>/construction/build-and-test/cross-unit-traceability.md` from that
output with a pass/fail verdict, per-ID coverage, owning stage/Unit, target
file, and every uncovered element. Any uncovered ID is a build-and-test finding
that must be surfaced at the approval gate. A criterion one Unit marked `N/A`
by handing it to another Unit, when no Unit built it, is uncovered: the output
lists it under `handed_off` with who handed it to whom; say so in the finding.

### Step 11: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage build-and-test --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never perform one in prose, and never narrate this bookkeeping to the user.

### Step 12: Completion

Present completion message and approval gate:

```
# :hammer: Build and Test Complete
```

Summary of all test instruction sets generated, readiness assessment, then:

When a target, done condition, or acceptance criterion that requires behavior
in a browser was checked only in Node or a DOM emulator, say so once, in one
line, naming what and where it ran, for example: "The transfer journey was
checked in Happy DOM, not a real browser." The person decides at the gate with
that in front of them.

When Refined Mockups ran, say in one line the `UX` decisions and the
measurable checks of `accessibility-checklist.md` (keyboard, contrast, screen
reader) no test exercised, only when there are any. When
`<record>/inception/refined-mockups/mockups-preview.html` exists, say in one
line which built screens to compare with it; when Refined Mockups wrote none
(API-only work, or one approved before the preview existed), name no file. Whether
the build matches the experience they approved, brand and feel included, is the
person's judgement at this gate; the tests cannot settle it.

```
**Review:** `<record>/construction/build-and-test/`
```

Approval gate: strictly 2-option (Approve / Request Changes).

## Sensors

This stage produces test-instruction markdown files under
`<record>/construction/build-and-test/` and runs the project's build
and test commands as part of execution. The instruction artefacts are
the agent-authored outputs the markdown-shape sensors check; the build
itself emits exit codes and a results report.

Imports: `required-sections`, `upstream-coverage`, `type-check`.

Upstream targets: `code-generation-plan`, `unit-test-instructions`, `code-summary`.

`type-check` inspects matching TypeScript/TSX code touched during test
generation.

`linter` is intentionally NOT imported. The canonical lint runs in the build
pipeline this stage drives, so importing it would duplicate findings; the
build exit code remains the authoritative signal.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
