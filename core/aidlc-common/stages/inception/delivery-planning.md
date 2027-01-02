---
slug: delivery-planning
phase: inception
execution: ALWAYS
condition: Always executes — capstone Inception stage, produces the detailed execution plan for Construction and Operation
lead_agent: aidlc-delivery-agent
support_agents:
  - aidlc-architect-agent
mode: inline
summary_confirmation: required
produces:
  - bolt-plan
  - team-allocation
  - risk-and-sequencing-rationale
  - external-dependency-map
  - delivery-planning-questions
consumes:
  - artifact: requirements
    required: true
  - artifact: stories
    required: false
  - artifact: mockups
    required: false
  - artifact: components
    required: true
  - artifact: architecture
    required: false
    conditional_on: brownfield
  - artifact: component-inventory
    required: false
    conditional_on: brownfield
  - artifact: unit-of-work
    required: true
  - artifact: unit-of-work-dependency
    required: true
  - artifact: unit-of-work-story-map
    required: false
  - artifact: contract-summary
    required: false
  - artifact: team-practices
    required: false
requires_stage:
  - units-generation
sensors:
  - required-sections
  - upstream-coverage
scopes:
  - enterprise
  - feature
  - mvp
  - classic
  - workshop
inputs: All Inception artifacts (requirements, stories, mockups, architecture, units), brownfield code knowledge (architecture and component inventory)
outputs: bolt-plan.md, team-allocation.md, risk-and-sequencing-rationale.md, external-dependency-map.md, delivery-planning-questions.md (under this stage's record dir, engine-resolved)
---

# Delivery Planning

## Steps

### Step 1: Load Prior Context

Read all Inception phase artifacts:
- Requirements from `<record>/inception/requirements-analysis/`
- User stories from `<record>/inception/user-stories/`
- Domain design (component catalogue) from `<record>/inception/domain-design/components.md` (if produced)
- Units from `<record>/inception/units-generation/`
- Inter-unit contracts from `<record>/inception/contract-design/contract-summary.md` (if produced) — contract ownership and open contract questions map onto Bolt sequencing and the walking skeleton
- Team formation from `<record>/ideation/team-formation/` (if exists)

When Domain Design was skipped because the changes modify only existing components, its catalogue is absent by design. Work from the requirements and the reverse-engineered code knowledge base at `aidlc/spaces/<active-space>/codekb/<repo>/` (the directory `codekb-path --repo <repo>` prints). Read the architecture and component inventory if present, and treat the existing code structure as the de-facto domain design. Never invent the content of a missing artifact.

**If practices-discovery executed**, resolve three sections from
`aidlc/spaces/<active-space>/memory/{project,team,org}.md` using the
most-specific non-empty statement:
- `## Way of Working` — base/target branch and merge strategy for Construction worktrees
- `## Walking Skeleton` — whether the first Bolt should be a minimal end-to-end slice (gated, separate user approval) or a regular Bolt
- `## Deployment` — parallel-vs-serial Bolt execution stance and approval-gate preferences

Use these affirmed practices when populating `bolt-plan.md`. If no narrower
statement exists (including when practices-discovery was skipped), use the
active space's `memory/org.md` defaults.

### Step 2: Generate Clarifying Questions

This stage records the preferred delivery sequence of Bolts. Construction follows the Unit dependency DAG from 2.7 and the selected iteration mode. Economic value cannot be derived from the DAG — that's a human value judgment.

**Definitions for this stage:**
- **Bolt** — per `stage-protocol.md` Glossary: the planned Construction delivery slice from this stage (2.9): one or more Units with a Definition of Done, a confidence hypothesis, and ownership. The engine does not consume `bolt-plan.md` for Unit grouping or walk order; runtime batches come from `unit-of-work-dependency.md`. A **Batch** is the group of Units that build concurrently (runtime; from that 2.7 artifact).

These definitions are for YOU. They are not written to be read out, and the user
has not seen them. Every one of them names something that is about to appear in
the questions you ask and the artifacts you write, so the first time a term
reaches the user it carries its own one-clause definition, in the sentence that
uses it rather than as a separate glossary. "Bolt" is the one that matters most,
because it is the vocabulary of the whole next phase: its first user-facing
mention reads as a Bolt plus what a Bolt is (one build pass over a piece of the
work, ending in something that runs), and later mentions read as just "Bolt".
Same treatment for a scoring model you propose by name and for the walking
skeleton. A term whose definition would not survive being compressed to a clause
is a term to replace with plain words instead.
- **Confidence hypothesis** — the observable behaviour that shipping the Bolt validates or falsifies (e.g., "latency stays under 200ms under 1k-rps load," "users complete signup without support tickets," "the event pipeline survives a 10x burst").
- **WSJF** (Reinertsen / SAFe) — Weighted Shortest Job First. Sequence score = (user-business value + time criticality + risk-reduction value) ÷ job size. Higher score ships first.
- **Walking skeleton** (Cockburn) — the first DAG Unit delivers the smallest working end-to-end slice through the relevant integration points. Its applicable design stages and Code Generation finish before later Units; a real integrated check and human checkpoint approval demonstrate the result.

Create `<record>/inception/delivery-planning/delivery-planning-questions.md` with questions. Strategic questions (one answer per project):

- What should we build first: the riskiest parts, the most valuable parts, a thin end-to-end slice that proves the whole thing hangs together, or some mix? If a mix, say which approach applies where.
- Should we score and rank the work with a formal model (WSJF-style: value and urgency against size)? If so, how much weight goes on risk, on value, and on size?
- How big should one Bolt be: a single Unit of Work or several dependency-linked Units? If the desired delivery slice cuts through a Unit, revisit Units Generation to split that Unit before grouping it into Bolts.
- Can several Bolts be built at the same time, or do they need to go one after another?
- Is anything outside this team going to hold us up (APIs, data, approvals, another team's hand-off)? For each one, capture who owns it, how long it takes, which Bolt it blocks, and what we do if it slips.
- What worries you most about this build, so we tackle it early?

Per-Bolt questions (the aidlc-delivery-agent loops these during artifact generation, one set of answers per Bolt in the plan):

- Which Units of Work does this Bolt bundle?
- Is this Bolt the thin end-to-end slice (the walking skeleton)? If yes, which parts of the architecture does it prove out?
- What has to be true for this Bolt to count as done?
- What will shipping this Bolt tell us that we do not know yet?
- Which mob is planned to build this Bolt? (References teams from 1.5 when 1.5 ran; when 1.5 was SKIP — mvp, classic — plan aidlc-developer-agent for all Bolts.) Who builds the Units is not this stage's question.

NOTE: Bolt sequencing records the economic rationale, while the engine consumes
the actual Unit DAG and iteration choice. When skeleton-on applies, confirm that
the first resolved DAG Unit is the smallest working integrated slice, name its
expected demo and the real project check that will prove it end to end, and make
its prerequisites explicit. If the decomposition cannot support that slice,
revisit Units Generation before Construction. Reordering only `bolt-plan.md`
does not change the Unit the engine builds first; never describe the first
design-stage review as a shipped skeleton.

NOTE: This stage plans the Bolt sequence. It does NOT decide which AIDLC stages to run or at what depth — that is handled by the `/aidlc` skill's scope selection.

Follow stage-protocol.md question flow.

### Step 3: Collect and Analyze Answers

Validate the chosen Bolt sequence respects 2.7's dependency DAG (with aidlc-architect-agent input). Flag any deviation from topological order so it can be justified in the rationale artifact.

### Step 4: Generate Artifacts

Create four artifacts in `<record>/inception/delivery-planning/`. These are
documents the user opens and reads at the gate, so the same rule the questions
follow applies to the prose inside them: a term of art carries a one-clause
definition at its first appearance in that file, and each file stands alone (the
reader may open `team-allocation.md` without having read `bolt-plan.md`). "Bolt",
"mob", "walking skeleton", "Program Board", and any scoring model named by
initials all qualify. Gloss and move on; do not restructure the artifact around
the explanation.

- `bolt-plan.md` — the preferred delivery sequence of Bolts. Start with a Markdown table headed `| Bolt | Units |`. List one row per Bolt in planned order and use exact Unit names separated by commas. Include every Unit once. Below the table, record each Bolt’s walking-skeleton marker if applicable, Definition of Done, confidence hypothesis ("what will shipping this Bolt prove?"), and expected demo. Explain that Construction follows the Unit dependencies and selected iteration mode.
- `team-allocation.md` — the planned Bolt-to-mob assignment. References teams from 1.5 when 1.5 ran (enterprise, feature). When 1.5 is SKIP (mvp, classic), plans aidlc-developer-agent (AI) for every Bolt. When team count > 1, this is the Program Board analog.
- `risk-and-sequencing-rationale.md` — the why behind the Bolt ordering: WSJF-style scoring, risk-first argument, walking-skeleton-first argument, or value-first argument. References the heuristic used (Cohn, Reinertsen CD3, or SAFe WSJF).
- `external-dependency-map.md` — gated items (external APIs, data availability windows, approval lead times, external-team hand-offs) mapped to the Bolts that consume them. Lightweight or empty when fully AI-contained.

### Step 5: Phase Boundary Verification

Run the Inception → Construction completeness audit. Read every
`traceability.json` produced by the Inception stages that executed:

- `<record>/inception/user-stories/traceability.json`
- `<record>/inception/domain-design/traceability.json`
- `<record>/inception/units-generation/traceability.json`

(Contract Design produces no `traceability.json` — it owns formal contracts,
not requirement coverage — so it does not contribute to this phase-boundary
check.) Confirm there are no unresolved findings, including `GAP`, `ORPHAN`, invalid
targets, or missing upstream IDs. Consolidate the tables into
`<record>/verification/phase-check-inception.md` with a pass/fail verdict at
the top. If any finding remains, stop the transition and revisit the owning
stage before Construction begins.

### Step 6: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage delivery-planning --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never perform one in prose, and never narrate this bookkeeping to the user.

**Construction iteration.** Read the recorded choice before you recommend
an order. New workflows start with `Construction Checkpoints: enabled` and
`Construction Iteration: unit-major` with `Construction Execution: serial`:
each Unit's applicable design stages and Code Generation run serially, followed
by its verified completion checkpoint.
An explicit stage-major choice remains valid. To enable later Code Generation
batches, obtain the human's execution choice, set iteration to stage-major, then
run `{{INVOKE}} engine state set-construction-execution swarm`. This works with
either gated or autonomous completion approval; the autonomy answer never changes
execution order. Unit-major stays serial and refuses a contradictory swarm
setting; select serial before returning to unit-major. For checkpoint-enabled work,
skeleton-on always completes the first DAG Unit's full integrated slice before
later Units, under either iteration order.

Preserve an existing explicit choice. When the person asks to change the order
("let's do each stage for both units together first"), run
`{{INVOKE}} engine state set-construction-iteration <unit-major|stage-major>` in
that turn and say its `notice` line word for word; do not ask them to confirm it.
Do not silently migrate a legacy workflow: without the checkpoint field it keeps
its prior first-stage review, and its late stage approvals come as one question.
Team-owned work keeps
its own per-stage or unit-end `unit_gate` policy. Plan Approval, summary
confirmation, and verification command selection remain human decisions under
either order and autonomy choice.

**Construction verification command.** For checkpoint-enabled work, preserve an
existing human-authorized command. Otherwise propose a real project check from
the project scan (`bun test`, `pytest`, `make check`, or the project's equivalent)
alongside the iteration/execution settings. This intent-level command is reused
at every Unit/batch checkpoint; it must check completed Units' working results
and, with skeleton-on, demonstrate the integrated slice end to end. It must run
every test level the project's testing rules require (the Testing Contract that
Code Generation renders from the memory's Testing Posture: unit, integration,
end-to-end as applicable) and the coverage check. When a required level cannot
run on this machine (no container runtime, no running service), say so in the
question: add to the Approve option's description the tests the command will not
run and why, for example "Runs typecheck and unit tests. Does not run the
integration tests: they need Docker, which is not installed." Never pick a
narrower command to avoid a missing runtime without saying so, and never answer
the gap with "CI runs them" when the plan skips CI Pipeline or the repository has
no CI configuration. If no runnable check
exists yet (greenfield), the human may defer selection; leave the field
unset and explain that the first checkpoint will ask before verification. Never
invent a placeholder or treat deferral as approval.

Only one protected question may be open per session. Ask protected questions
one at a time and wait for the answer before anything else.

Use one nonblank line of at most 1024 characters after trimming leading/trailing
whitespace. The tools refuse control characters (including newline, CR, tab, or
NUL) and display-spoofing characters: Unicode format characters (including
zero-width and bidi controls), line/paragraph separators, and no-break space
(U+00A0). The trimmed command is recorded, hashed, and executed unchanged. Put
multiline checks in a script and record its invocation. Before presenting the command, write it as
UTF-8 text to `<record>/verification-command.txt` using the harness's
file-write tool (Write/edit), never a shell `echo` or heredoc. Repo-derived
command text must never be interpolated into a shell line: shell substitutions
could execute before the human approves. Pass only the record-relative file path
below; the command finds the session it runs in by itself, so pass no session
and never look one up:

```bash
{{INVOKE}} engine log decision --stage "<directive.stage>" --checkpoint verification-command --command-file verification-command.txt --decision "Use this command to verify each completed Unit?" --options "Approve,Request Changes"
```

Copy the complete canonical command exactly from the `command` field in the
`log decision` tool's JSON output into the structured question's code span; never
abbreviate or substitute a summary, prefix, or digest. Use a code-span delimiter
long enough to preserve any backticks in the command. The human can also open
`<record>/verification-command.txt`. Wait for the human:

```question
prompt: "Use this command to verify each completed Unit? `<full command>`"
header: Verification
multiSelect: false
options:
  - label: Approve
    description: Record this command for all Unit and batch checkpoints in this intent.
  - label: Request Changes
    description: Propose a different project check before running verification.
```

Read the person's reply and record the choice they made. The
human-turn hook keeps that they replied to this question and their exact words;
a reply typed in a new chat is kept for it while it is the newest question
asked, and a reply to another question does not count. When they
approve, record their answer, and set the command with the matching tool-owned
receipt:

```bash
{{INVOKE}} engine log answer --stage "<directive.stage>" --checkpoint verification-command --command-file verification-command.txt --details "Approve"
{{INVOKE}} engine state set-construction-verification-command --command-file verification-command.txt
```

For **Request Changes**, record the same `log answer` with
`--details "Request Changes"`, leave the state unchanged, and propose another
command. Never auto-approve, write the state field without the receipt, or use
generic `state set`. A later change requires a new human decision/answer receipt
and the typed setter; an autonomy grant does not authorize command selection.

### Step 7: Present Completion & Request Approval

Completion emoji: :calendar:
Review path: `<record>/inception/delivery-planning/`
Approval gate: Approve (Continue to `<directive.next_stage>`, the stage the engine names) / Request Changes.

## Sensors

This stage's outputs are markdown artefacts under `<record>/inception/delivery-planning/`.

Imports: `required-sections`, `upstream-coverage`.

Upstream targets: `requirements`, `stories`, `mockups`, `components`, `unit-of-work`, `unit-of-work-dependency`, `unit-of-work-story-map`, `contract-summary`, `team-practices`.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
