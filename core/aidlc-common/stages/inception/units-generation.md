---
slug: units-generation
phase: inception
execution: ALWAYS
condition: Always executes when in scope. Produces the dependency DAG that Stage 2.9 Delivery Planning consumes for Bolt sequencing. In the compiled scope grid, 2.7 (Units Generation) and 2.9 (Delivery Planning) travel together — both EXECUTE or both SKIP per scope.
lead_agent: aidlc-architect-agent
support_agents:
  - aidlc-delivery-agent
mode: inline
summary_confirmation: required
reviewer: aidlc-architecture-reviewer-agent
review_artifact: unit-of-work
reviewer_max_iterations: 2
review_class: advisory
produces:
  - unit-of-work
  - unit-of-work-dependency
  - unit-of-work-story-map
  - traceability
consumes:
  - artifact: components
    required: true
  - artifact: architecture
    required: false
    conditional_on: brownfield
  - artifact: component-inventory
    required: false
    conditional_on: brownfield
  - artifact: decisions
    required: false
  - artifact: requirements
    required: true
  - artifact: stories
    required: false
  - artifact: mockups
    required: false
  - artifact: interaction-spec
    required: false
requires_stage:
  - domain-design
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
inputs: <record>/inception/domain-design/components.md (if produced), brownfield code knowledge (architecture and component inventory), <record>/inception/requirements-analysis/requirements.md, <record>/inception/user-stories/stories.md (if produced), <record>/inception/refined-mockups/mockups.md and interaction-spec.md (if produced)
outputs: unit-of-work.md, unit-of-work-dependency.md, unit-of-work-story-map.md, traceability.json (under this stage's record dir, engine-resolved)
---

# Units Generation

NOTE: **Stage 2.7 produces the dependency DAG (topology). Stage 2.9 Delivery Planning chooses the economic path through it (Bolt sequence).** 2.7 MUST NOT recommend an implementation order or identify a critical path — those are 2.9's economic-sequencing decisions. This stage describes what can depend on what; 2.9 decides what to ship first and why.

---

## Steps

### PART 1: Planning

### Step 1: Load Prior Context

- Read the component catalogue from `<record>/inception/domain-design/components.md` (if produced: the fenced `yaml` block plus the diagram, summary, and rationale)
- Read the Architecture Decision Records from `<record>/inception/domain-design/decisions.md` (if produced) — the boundary/ownership ADRs constrain how components may be grouped into units (a decision to keep two components separately deployable, for instance, forbids bundling them into one unit)
- Read `<record>/inception/requirements-analysis/requirements.md`
- Read `<record>/inception/user-stories/stories.md` (if produced)
- Read `<record>/inception/refined-mockups/mockups.md` and `interaction-spec.md` (if produced) — they list the screens, controls and commands the stories are reached through, and each one needs a Unit that builds it

When Domain Design was skipped because the changes modify only existing components, its catalogue is absent by design. Work from the requirements and the reverse-engineered code knowledge base at `aidlc/spaces/<active-space>/codekb/<repo>/` (the directory `codekb-path --repo <repo>` prints). Read the architecture and component inventory if present, and treat the existing code structure as the de-facto domain design. Never invent the content of a missing artifact.

### Step 2: Create Decomposition Plan with Questions

Create `<record>/inception/units-generation/units-generation-questions.md` with questions using [Answer]: tag format:
- Unit boundary strategy (by service, by feature, by domain, by deployment target)
- Unit granularity preference (coarse-grained vs. fine-grained)
- Dependency ordering preferences (strict topological only, or allow parallelism between independent units)
- Integration points and contracts between units (APIs, shared data, events)
- Deployment model (monolithic deploy, independent deploy, hybrid)

When skeleton-on is applicable, shape the first Unit in the resolved DAG order
as the smallest working integrated slice, with enough real implementation to
exercise its integration path end to end. Decompose subsequent capabilities as
later Units; avoid making the first Unit only an isolated design document or
layer that cannot run without later Units. Respect genuine dependencies and
architectural boundaries; resolve an incompatible decomposition with the human
before approving it. Delivery Planning confirms the expected demo and real
integrated check. Economic priorities (value-first or risk-first for the remaining
work) still belong to Delivery Planning; do not duplicate that interview here.

### Step 3: Collect and Analyze Answers

Collect answers following stage-protocol.md §3 question flow (collect answers, write back to file), but hold its consolidated summary until Step 4's plan approval is answered.
- MANDATORY ambiguity analysis: scan for vague language, contradictions, missing details
- Create follow-up questions if ANY ambiguity found
- Resolve all ambiguities before proceeding

### Step 4: Get Plan Approval

The plan approval is the stage's last ordinary question. Append it to `units-generation-questions.md` as the next `## Q<n>` (the next unused number, with no trade), before the Consolidated Summary Confirmation, then ask it and record its answer like any other question:
- Summarize the approach in the question: unit boundary strategy, estimated unit count, dependency structure, and the proposed kind per unit (service/spec/ui/packaging/library) so the human confirms the design-artifact scope each unit will carry into Construction
- Options: Approve Plan / Revise Plan, lettered like any other question and ending with `X. Other (please specify)`
- On Revise Plan, revise the plan from what they asked to change and ask it again as a new `## Q<n>` at the next number. When they named no change, first ask what should change, as a `## Q<n>` with a blank `[Answer]:`, and end the turn

The same holds when the stage resumes with its questions already in the file: when the plan approval is not there yet, ask it before the Consolidated Summary Confirmation.

When the step asks for the summary confirmation, present the consolidated summary only after the person approves the plan, with the approved plan among its bullets: that one confirmation covers the plan. Never add the plan approval after a Consolidated Summary Confirmation, or under a heading of its own: the engine refuses the stage's review for any section after the summary other than `Q<n>`, `Requested Changes Feedback` or one `Assumption Confirmation`, and a `Q<n>` there needs the summary confirmed again. Only a later revision of a plan whose summary was already confirmed follows the summary module's later-round rule.

---

### PART 2: Generation

### Step 5: Execute Plan — Generate Unit Artifacts

Based on the approved plan, generate 4 artifacts in `<record>/inception/units-generation/` (the three Unit artifacts below plus `traceability.json`, whose contents are specified at the end of this step):

**unit-of-work.md:**
- Unit definitions (name, description, boundaries)
- A stable short ID `U{n}` for every Unit and its directory. The directory is the Unit's name from the edge block below: the engine writes the Unit's construction artifacts under `construction/<unit-name>/`, so name each Unit `u{n}-{description}` and the ID reads off its directory. Include both in a table (`Unit ID` and `Directory`) so downstream tools can join story-map IDs to filesystem paths.
- Unit responsibilities (what each unit owns and delivers)
- Deployment model per unit (standalone, shared, embedded)
- Relative complexity estimate per unit (S/M/L/XL)
- Unit kind per unit: `service` | `spec` | `ui` | `packaging` | `library` (what the unit IS, which drives which construction design artifacts apply to it: a spec owes no scalability doc, a packaging unit no business-logic model). `service` = a deployed executable; `spec` = a contract/schema consumed in place; `ui` = a frontend surface; `packaging` = build/distribution artefacts; `library` = reusable code with no standalone runtime. Omit only if none genuinely fits; an untagged unit receives the full design-artifact matrix.
- Implementation notes and constraints per unit
- Likely repos per unit, when this work records repos (`/aidlc intent --json` lists them as `repos`): the repos each Unit will probably change, or in one big repo the folders inside it (`platform/services/billing`). A guide for whoever builds the Unit, easy to change: what a Unit changes is whatever its build writes

**unit-of-work-dependency.md:**
- Dependency DAG between units (directed edges: "A depends on B"). Must be cycle-free.
  A Unit depends on every Unit whose code its own code or tests need to build or pass. Units with no edge between them may be built at the same time, each in its own copy of the project with none of the others' work in it, so each Unit's code and tests must pass with its own code, the Units it depends on, and the project as it stands.
- Integration points between units (APIs, shared data, events)
- Parallel development opportunities (sets of units with no dependency between them — multiple valid topological orderings exist)
- When skeleton-on applies, identify the first resolved DAG Unit as the integrated slice and explain how it can run before later Units. A marker only in `bolt-plan.md` cannot change the runtime DAG order.
- A REQUIRED fenced `yaml` edge block (below) — the machine-readable mirror of the prose DAG. The downstream batch fan-out is computed from this block, not the prose, so it must be present, well-formed, and cycle-free. The engine reads it before this stage's review and before its gate, and when it cannot, it hands back the exact defect to fix first; the `required-sections` sensor also checks it at the gate.

The fenced block lists every unit with its direct dependencies (the unit names it depends on) and, optionally, each unit's `kind`. Independent units carry `depends_on: []`. Author new Unit names as lowercase path-segment identifiers: a lowercase letter followed by lowercase letters, digits, or hyphens, with a maximum of 64 characters. The runtime also preserves safe legacy single-segment names beginning with a digit or containing uppercase letters, underscores, or dots; autonomous swarms map those names to deterministic internal Bolt slugs while retaining the original Unit identity in directives and audit records. Do not rename an in-flight legacy Unit merely to normalize its spelling. Name each unit exactly once; every name in a `depends_on` list must be a declared unit; no unit may depend on itself; the edges must be acyclic. Each `kind:`, when present, must be one of `service | spec | ui | packaging | library` (an invalid value fails the edge-block sensor at this gate); omit it to keep the unit on the full construction design-artifact matrix. When this work records repos, give each unit its likely repos as `repos:`, the same list as in `unit-of-work.md` (a repo name, or a folder inside one); omit it otherwise:

```yaml
units:
  - name: <unit-name>
    kind: service
    repos: [<repo>, <repo>/<folder>]
    depends_on: []
  - name: <another-unit>
    kind: spec
    depends_on: [<unit-name>]
```

NOTE: This artifact describes topology only. It does NOT pick a single "recommended build order" or identify a critical path — those are economic decisions made in 2.9 (Delivery Planning) using this DAG as input.

**unit-of-work-story-map.md:**
- One row per upstream item, keyed the way the traceability enumeration below is keyed. When `stories.md` is produced, key every row by `USx.y`; only `USx.y` rows are read. Otherwise key rows by `FR`, and optionally add an `NFR` row for any NFR this scope also traces; a requirement with sub-requirements is traced through its `FR{n}.{m}` IDs, so key its rows by those. Each row names the implementing Unit `U{n}` ID and directory name, for example `| US1.1 | U1 | u1-ledger |`; separate several Units in one cell with `;`. Every Unit a row names traces all of that row's acceptance criteria in its Functional Design, so name a Unit on a row only when it implements part of that item
- Rows that span multiple units (cross-cutting concerns)
- When mockups were produced, every screen, control and command they show belongs to a Unit whose responsibilities in `unit-of-work.md` say it builds it. A screen no Unit's responsibilities name is a gap in the plan, not a detail for Functional Design to find
- With `stories.md`, a story whose row names only `library`, `spec` or `packaging` Units also names the Unit that builds its screen, command or endpoint, or says how it is reached in a column headed `Reached through`: `existing: <where>` when the product already has the place, `interface` when its caller is a developer or another system. When one answer holds for every story, write it once below the table as `Reached through: <answer>`
- Implementation order within each unit
- A story the person decides no Unit builds, because it is handled outside Construction (in Operation, say): write `none` in its Units cell, and give its `traceability.json` row `Deferred` with the reason and where it is handled as the `target`. `N/A` does not settle it
- A finished Unit keeps its built work as it is: give it no new story or criterion
- Coverage verification: every enumerated ID assigned, every unit has rows

Create `<record>/inception/units-generation/traceability.json` by running
`{{INVOKE}} engine sensor-traceability --stage units-generation --output-path <that path> --write-upstream`:
when `stories.md` exists it lists every `USx.y`, otherwise every `FR`
Requirements Analysis recorded, a requirement with sub-requirements through its `FR{n}.{m}` IDs,
each with a `GAP` row. Set each row's `status` and `target`: each `OK` target is one Unit ID or construction directory that also appears on
that ID's row in `unit-of-work-story-map.md`:

```json
{
  "stage": "units-generation",
  "upstream_ids": ["US1.1", "US1.2"],
  "coverage": [
    { "id": "US1.1", "status": "OK", "target": "U1" },
    { "id": "US1.2", "status": "GAP" }
  ]
}
```

### Step 6: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage units-generation --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never perform one in prose, and never narrate this bookkeeping to the user.

### Step 7: Present Completion & Request Approval

Use stage-protocol.md completion template with completion emoji: :wrench:
- Summary of units defined (with each unit's kind), dependencies mapped, stories assigned
- Review path: `<record>/inception/units-generation/`
- Structured approval question with options: Approve (Continue to `<directive.next_stage>`, the stage the engine names) / Request Changes

## Sensors

This stage's outputs are markdown artefacts under `<record>/inception/units-generation/`.

Imports: `required-sections`, `upstream-coverage`, `traceability`.

Upstream targets: `components`, `decisions`, `requirements`, `stories`.

For `unit-of-work-dependency.md`, `required-sections` also requires a
well-formed, cycle-free fenced `yaml` edge block. `traceability` owns
`traceability.json`, derives the Unit set, and verifies every story, or every
fallback `FR` when `stories.md` is not produced, maps to its declared target
Unit. With `stories.md` it also names every story whose row holds only
`library`, `spec` or `packaging` Units and no `Reached through` answer.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
