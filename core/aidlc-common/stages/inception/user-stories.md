---
slug: user-stories
phase: inception
execution: CONDITIONAL
condition: Execute when user-facing features, multiple personas, complex business logic, or cross-team work is involved. Skip for pure refactoring, isolated bug fixes, infrastructure-only changes, or developer tooling.
lead_agent: aidlc-product-agent
support_agents:
  - aidlc-design-agent
  - aidlc-developer-agent
  - aidlc-quality-agent
mode: mob
summary_confirmation: required
reviewer: aidlc-product-lead-agent
review_artifact: stories
reviewer_max_iterations: 2
review_class: advisory
produces:
  - stories
  - personas
  - user-stories-assessment
  - traceability
consumes:
  - artifact: requirements
    required: true
  - artifact: business-overview
    required: false
    conditional_on: brownfield
  - artifact: component-inventory
    required: false
    conditional_on: brownfield
  - artifact: team-practices
    required: false
requires_stage:
  - requirements-analysis
sensors:
  - required-sections
  - upstream-coverage
  - traceability
scopes:
  - enterprise
  - feature
  - mvp
  - classic
  - workshop
inputs: <record>/inception/requirements-analysis/requirements.md, RE artifacts (if brownfield)
outputs: stories.md, personas.md, user-stories-assessment.md, traceability.json (under this stage's record dir, engine-resolved)
---

# User Stories

## Steps

### Step 1: Load the Lead Persona (mob stage)

The step carries the aidlc-product-agent persona (`directive.lead_persona`); work
this stage as that agent. Read every path in `directive.inline_context_paths` per
the stage protocol: for this mob it holds the product agent's shared and role
knowledge only. The product manager owns the inline draft and integration work.

This stage runs `mode: mob` (stage-protocol-ensemble.md §5 "Multi-agent stages"): the support agents (aidlc-design-agent for user experience, aidlc-developer-agent for implementability, aidlc-quality-agent for testability) are NOT voices to adopt — they are dispatched as independent participants during PART 2. Do not load their personas into your own context.

### Step 2: Validate User Stories Are Needed

Assess whether user stories add value for this project. Provide reasoning:
- **Execute if**: user-facing features, multiple user personas, complex business logic, cross-team coordination needed
- **Skip if**: pure refactoring, isolated bug fixes, infrastructure-only, developer tooling

Create `<record>/inception/user-stories/user-stories-assessment.md` documenting the assessment:
- Decision: Execute or Skip
- Rationale: Why user stories are or are not needed for this project
- Factors considered: project type, user-facing scope, complexity signals
- If executing: key areas where stories will add the most value
- If skipping: what alternative coverage exists (e.g., requirements alone are sufficient)

If skipping, run
`{{INVOKE}} engine orchestrate report --stage user-stories --result skipped --reason '<reason>'`.
The engine records the skip and advances to the next in-scope stage.

### Step 3: Load Prior Context

- Read `<record>/inception/requirements-analysis/requirements.md`
- If brownfield: Read relevant RE artifacts from `aidlc/spaces/<active-space>/codekb/<repo>/` (the directory `codekb-path --repo <repo>` prints)

---

## PART 1: Planning

### Step 4: Create Story Plan with Questions

Create a story plan in `<record>/inception/user-stories/user-stories-questions.md` containing:
- **Persona development approach** — Who are the users? What are their goals?
- **Story format** — Using INVEST criteria (Independent, Negotiable, Valuable, Estimable, Small, Testable)
- **Story prioritization** — Assign MoSCoW priority (Must Have / Should Have / Could Have / Won't Have) to each story based on requirements analysis. The MVP boundary will be formally decided during Delivery Planning; story priorities inform that decision.
- **Breakdown approach options** — By feature, by persona, by workflow, by domain area, by epic
- **Story granularity question** — Always ask how finely to cut the stories, with exactly these choices before `X. Other (please specify)`: `A. Coarse` (a few large stories, one per capability), `B. In between`, `C. Fine` (many small stories, one per behaviour)
- **Embedded questions** — Using [Answer]: tag format for user input on personas and the story granularity question above

### Step 5: Collect Answers

Collect answers following stage-protocol.md §3 question flow (collect answers, write back to file).

### Step 6: Analyze Answers

MANDATORY ambiguity analysis:
- Scan ALL responses for vague language ("mix of", "not sure", "depends")
- Check for contradictions between answers
- Identify missing details
- Create follow-up questions if ANY ambiguity found

### Step 7: Present plan and generate

Present the story plan summary (persona count, story count, breakdown approach) inline. Then immediately proceed to PART 2: Generation. The user will review and approve the combined output (plan + generated stories) at the completion gate.

If the user interjects with feedback before generation completes, treat it as a revision request — update the plan accordingly before continuing generation.

---

## PART 2: Generation (mob elaboration)

### Step 8: Execute Plan — Generate Stories and Personas via the Mob

This is the mob-elaboration ritual: the Product Manager (lead) owns the
draft, Developers and QA (and Design) collaborate as independent
participants, and the Product Leader reviews afterwards (`stage-protocol-reviewer.md` §12a).

**Round 0 — lead drafts.** As the lead, based on the approved plan, draft:

**`<record>/inception/user-stories/personas.md`:**
- User persona definitions (name, role, goals, pain points, context)
- Persona relationships and priority ranking

**`<record>/inception/user-stories/stories.md`:**
- Right under the title, on a line of its own, the answer to the story granularity question: `**Granularity:** coarse` for A, `**Granularity:** in-between` for B, `**Granularity:** fine` for C. The key and the value stay in English whatever the conversation language; the run report reads this line. Leave the line out when the person answered Other.
- User stories in standard format: "As a [persona], I want [goal], so that [benefit]". Give each story a stable `US{group}.{seq}` ID (for example `US1.1`).
- Acceptance criteria for each story. Give each criterion a three-segment `AC{story-group}.{story-seq}.{criterion-seq}` ID (for example `AC1.1.1`).
- Story priority (Must Have / Should Have / Could Have / Won't Have)
- Story dependencies and relationships
- INVEST compliance notes

**Round 1 — dispatch the mob.** Per stage-protocol-collaborators.md `mode: mob`,
dispatch exactly the collaborators the directive lists in `support_agents`, in
parallel against the draft (artifacts by path: the two draft artifacts, the Q&A
file, requirements.md; rules per `stage-protocol.md` § "For subagent stages" step 2),
mutually blind. Each WRITES its contribution file at
`<record>/inception/user-stories/contributions/<agent-slug>.md` (§11 format:
identity-marker first line, Contribution, Positions): design on UX and
persona fidelity, developer on implementability and story sizing, quality on
testability of the acceptance criteria.

**If `directive.support_agents` is empty, skip Round 1 and the triage below** —
the collaborators switch is off for this scope, so the lead works alone
(§5): your draft stands as the user stories, with no mob round to dispatch,
integrate, or triage, and no contribution files.

**Integrate and triage.** As the lead, fold the contributions into the two
artifacts, then triage unresolved objections per stage-protocol-collaborators.md: a judgment call (both
positions legitimate) goes to the user NOW as a structured question (add it
to the questions file first, blank `[Answer]:` tag); a knowledge dispute
goes to **round 2** — re-dispatch only the objecting agent(s) with the
revised draft and the other participants' positions (they update their own
contribution files). Maintained dissent is quoted verbatim in the Step 10
completion summary. The dispatched collaborators' contribution files are this
stage's ensemble evidence — the engine refuses approval while any in the
directive's effective `support_agents` is missing. A lead working alone has none.

**Write element-level traceability.** Create
`<record>/inception/user-stories/traceability.json` by running
`{{INVOKE}} engine sensor-traceability --stage user-stories --output-path <that path> --write-upstream`:
it lists every `FR` and `NFR` ID Requirements Analysis recorded in
`upstream_ids`, each with a `GAP` row (a requirement with sub-requirements is
traced through its `FR{n}.{m}` IDs and needs no row of its own). Set each
row's `status` and `target`: `OK` targets must name one or more existing
`USx.y` IDs. Use `Deferred`
only with a named downstream stage and `N/A` only with a justification:

```json
{
  "stage": "user-stories",
  "upstream_ids": ["FR1", "FR2", "NFR1"],
  "coverage": [
    { "id": "FR1", "status": "OK", "target": "US1.1, US1.2" },
    { "id": "NFR1", "status": "Deferred", "target": "nfr-requirements" },
    { "id": "FR2", "status": "GAP" }
  ]
}
```

### Step 9: Open the Approval Gate

After verifying the three lead artifacts and every dispatched collaborator's
contribution file (none when the lead works alone), run:

```bash
{{INVOKE}} engine orchestrate report \
  --stage user-stories --result awaiting-approval
```

If the engine refuses missing or malformed ensemble evidence, restore that
evidence before presenting the human gate.

### Step 10: Present Completion & Request Approval

Use stage-protocol.md completion template with completion emoji: :books:
- Summary of personas and stories produced
- Review path: `<record>/inception/user-stories/`
- Structured approval question with options: Approve / Request Changes. On the Approve option's description write `Continue to <next stage name>`, taking that name from the `next_stage` field of the reply that opened the gate, else the run-stage directive's (`Complete workflow` when it is null) - the user sees the real stage name, never a field name.

STOP for the human response, then read it. Report **Approve** with
`--result approved --user-input "Approve"`; report
**Request Changes** with `--result rejected --user-input "Request Changes"`
(their words are kept with the record; add `--reason` only to say more), run the
revision loop, and report `--result revised` before re-presenting. The engine
owns every lifecycle transition and advancement.

## Sensors

This stage's outputs are markdown artefacts under `<record>/inception/user-stories/`.

Imports: `required-sections`, `upstream-coverage`, `traceability`.

Upstream targets: `requirements`, `business-overview`, `component-inventory`, `team-practices`.

`traceability` owns `traceability.json`, verifies every requirement is
declared and covered, and checks that each `OK` target exists in `stories.md`.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
