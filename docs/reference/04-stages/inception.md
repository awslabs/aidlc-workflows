# Inception Phase -- Stage Reference (2.1--2.9)

## Phase Overview

The Inception phase is the third of five phases in the AI-DLC methodology. It
transforms the Ideation phase's business intent and scope into concrete
technical artifacts: reverse-engineered codebase understanding (for brownfield
projects), team practices and operational rules, formal requirements, user
stories, refined mockups, application architecture, unit-of-work decomposition,
and a delivery plan that governs the Construction phase.

Inception runs stages 2.1 through 2.9 (9 stages) and concludes with a phase
boundary verification check at Stage 2.9 (Delivery Planning) before handing
off to Construction.

> **Path convention.** Each workflow's artifacts live under its **intent record
> dir** — `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/` (where `<space>` is
> `default` unless a non-default space is in play, `<YYMMDD>` is a compact UTC
> date prefix so records sort chronologically, and `<label>` is a short
> kebab-case essence of the request; same-day collisions get a numeric counter).
> The canonical, collision-proof id is the UUIDv7 recorded in the `intents.json`
> registry row — the dir name is just a human-readable label. Below, `<record>/`
> is shorthand for that dir; e.g.
> `<record>/inception/requirements-analysis/requirements.md` expands to
> `aidlc/spaces/default/intents/<YYMMDD>-<label>/inception/requirements-analysis/requirements.md`.
> Reverse Engineering outputs are the exception: they live outside the intent
> record in the durable, per-repository store
> `aidlc/spaces/<active-space>/codekb/<repo>/`.
> (Projects created before the per-intent layout used a flat tree; the engine
> migrates them on first run.)

The phase contains three dispatched topologies: the two-link Reverse
Engineering pipeline at Stage 2.1, the Practices Discovery hub-and-spoke at
Stage 2.2, and the User Stories mob at Stage 2.4. Their support agents take part
when collaborators are on (the `collaborators` setting, shipped on only for `enterprise`; `/aidlc --collaborators on` turns it on for one piece of work).
With collaborators off, the engine hands each stage an empty `support_agents`
list and the lead runs alone: the developer is the pipeline's only link and
writes the 9 artifacts itself, Practices Discovery skips the spokes, User Stories
skips the mob round, and no contribution files are owed. The steps below
describe the full roster.

**Key characteristics of the Inception phase:**

- The phase begins with a technical discovery stage (2.1 Reverse Engineering)
  that uses a two-link pipeline, followed by a methodology-discovery stage
  (2.2 Practices Discovery) that uses a subagent hub-and-spoke, then an inline
  requirements stage, a mob story stage, and five inline design/planning stages.
- Stage 2.1 uses a two-link pipeline: aidlc-developer-agent scans the code,
  then aidlc-architect-agent synthesizes the scan into 9 structured artifacts. It
  checks each brownfield repository's existing store before the human chooses
  reuse, a replacing full rescan, or a focused scan that cumulatively merges
  knowledge into the shared store.
- Stage 2.2 runs the same topology on greenfield and brownfield work:
  pipeline-deploy lead draft, mutually blind quality/developer/devsecops
  spokes, human interview, then lead integration. On affirmation, content is promoted from
  `<record>/inception/practices-discovery/` to the space's memory layer —
  `aidlc/spaces/<active-space>/memory/team.md` and `project.md` —
  the cross-row promotion that makes this stage structurally distinct from every other stage.
- Stage 2.7 produces `unit-of-work.md`, which defines the units that drive
  the phased construction flow in the Construction phase.
- Stage 2.9 produces the approved Bolt plan (economic sequence, multi-Unit
  grouping, DoD, confidence hypothesis, ownership). That plan is planning
  content; Construction's runtime batches come from
  `unit-of-work-dependency.md` (2.7). Stage 2.9 reads
  `aidlc/spaces/<active-space>/memory/{org,team,project}.md` for the team's Way
  of Working, Walking Skeleton stance, and Deployment sections.
- The phase boundary verification at Stage 2.9 validates Requirements to
  Stories to Architecture alignment.

**Scope-driven stage inclusion:**

| Scope            | Stages Included                                                |
|------------------|----------------------------------------------------------------|
| enterprise       | All 2.1--2.9                                                   |
| feature          | All 2.1--2.9                                                   |
| mvp              | 2.1 (if brownfield), 2.2, 2.3, 2.4, 2.5 (if UI), 2.6, 2.7, 2.8, 2.9 |
| poc              | 2.1 (if brownfield), 2.3 (minimal)                             |
| bugfix           | 2.1 (if brownfield -- find the bug), 2.3 (minimal -- bug description) |
| refactor         | 2.1 (if brownfield -- understand current code), 2.3 (minimal)  |
| infra            | 2.2, 2.3 (infra requirements)                                  |
| security-patch   | 2.1 (if brownfield -- find vulnerability context), 2.3 (minimal) |
| classic          | 2.1--2.9                                                       |
| workshop         | 2.1--2.9                                                       |
| express          | 2.1 (if brownfield), 2.3                                      |

---

## Stage Summary Table

| Stage | Name                   | Condition   | Lead Agent             | Support Agents                                       | Mode                             |
|-------|------------------------|-------------|------------------------|------------------------------------------------------|----------------------------------|
| 2.1   | Reverse Engineering    | CONDITIONAL | aidlc-developer-agent        | aidlc-architect-agent                                      | pipeline (aidlc-developer-agent → aidlc-architect-agent, 2-link chain) |
| 2.2   | Practices Discovery    | CONDITIONAL | aidlc-pipeline-deploy-agent  | aidlc-quality-agent, aidlc-developer-agent, aidlc-devsecops-agent      | subagent (hub-and-spoke on greenfield and brownfield) |
| 2.3   | Requirements Analysis  | ALWAYS      | aidlc-product-agent          | --                                                   | inline                           |
| 2.4   | User Stories           | CONDITIONAL | aidlc-product-agent          | aidlc-design-agent, aidlc-developer-agent, aidlc-quality-agent | mob                              |
| 2.5   | Refined Mockups        | CONDITIONAL | aidlc-design-agent           | aidlc-product-agent                                        | inline                           |
| 2.6   | Domain Design     | CONDITIONAL | aidlc-architect-agent        | aidlc-aws-platform-agent, aidlc-design-agent               | inline                           |
| 2.7   | Units Generation       | ALWAYS      | aidlc-architect-agent        | aidlc-delivery-agent                                       | inline                           |
| 2.8   | Contract Design        | CONDITIONAL | aidlc-architect-agent        | aidlc-aws-platform-agent                                   | inline                           |
| 2.9   | Delivery Planning      | ALWAYS      | aidlc-delivery-agent         | aidlc-architect-agent                                      | inline                           |

---

## Stage 2.1: Reverse Engineering

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.1                                                                    |
| Condition        | CONDITIONAL -- brownfield; verified-current stores may be reused        |
| Lead Agent       | aidlc-developer-agent                                                        |
| Support Agents   | aidlc-architect-agent                                                        |
| Mode             | pipeline (2-link chain: aidlc-developer-agent scans, aidlc-architect-agent synthesizes and writes; the developer alone when collaborators are off) |
| Completion Emoji | (uses stage-protocol.md completion template)                           |

### Purpose

Reverse Engineering performs a comprehensive analysis of the existing codebase
for brownfield projects. It runs as a two-link pipeline (`mode: pipeline`):
first, the aidlc-developer-agent scans the entire codebase, leaving out AI-DLC's
own install; then, the aidlc-architect-agent synthesizes the scan results into 9
structured artifacts and writes them. These artifacts provide the technical
foundation that all subsequent Inception and Construction stages build upon.

**Rerun guard:** Reverse Engineering checks each repository's recorded scope
and working-tree fingerprint before scanning. The fingerprint leaves out
AI-DLC's own install, settings, and the root files it writes into, so an AI-DLC
update or setting change does not make a store stale. The human may reuse a
verified-current store whose coverage fits the intent; stale, unverified,
legacy, or mismatched stores require a full or focused rescan. A store this
run of the stage already scanned and published (a new chat picking the stage
up) is not offered back: the stage goes on to its approval. Full rescans
replace the store; focused rescans merge newly analyzed areas into it while
preserving prior prose. For multi-repo intents, all decisions are resolved
before one stage-level lifecycle report.

### Inputs

- `<record>/aidlc-state.md` (project type confirmation)

### Steps

1. **Check Conditions** -- Read `<record>/aidlc-state.md` to confirm the
   project type is brownfield. If the project is not brownfield, skip this
   stage with `aidlc-orchestrate.ts report --stage reverse-engineering
   --result skipped --reason "greenfield workspace has no existing codebase to
   reverse engineer"`. The engine records `[S]` and routes onward atomically.

2. **Developer Code Scan** -- Delegate to Task tool with the aidlc-developer-agent
   subagent (`subagent_type="aidlc-developer-agent"`). The agent's persona and
   knowledge load automatically; the conductor does not inject the persona.
   Include workspace state from `aidlc-state.md` as context.

   The developer scans the entire codebase for:
   - All packages, modules, and their purposes
   - Build systems, configuration, and dependency relationships
   - External and internal APIs (endpoints, contracts, methods)
   - Frameworks, libraries, and their versions
   - Test directories, test frameworks, coverage configuration
   - Code quality indicators (linting, CI/CD, documentation)
   - Technical debt signals

   The developer writes its scan, following the Developer Code Scan Template in
   `{{HARNESS_DIR}}/knowledge/aidlc-developer-agent/re-artifacts.md`, to a
   durable handoff file: `<record>/inception/reverse-engineering/developer-scan.md`
   for the project-root repo, or `developer-scan-<repo>.md` for a registered
   repo. Its return names that path and any concerns, not the scan body.

3. **Architect Synthesis** -- Delegate to Task tool with the aidlc-architect-agent
   subagent (`subagent_type="aidlc-architect-agent"`); its persona and knowledge
   also load automatically. Pass the developer's handoff path (the architect
   reads the file) and the template path, plus workspace state from
   `aidlc-state.md`. Resolve the repository's output directory with
   `aidlc engine workspace codekb --repo <repo>`.
   Immediately before the scan, capture source/store generations with
   `codekb-snapshot`, and pass the existing store plus its snapshot to the
   architect. In a brownfield project with no store yet:

   ```text
   $ aidlc engine workspace codekb-snapshot --repo shop-api --paths ./ --json
   {"repo":"shop-api","store":"aidlc/spaces/default/codekb/shop-api/","paths":["./"],"store_generation":"none","source_fingerprint":"git:bc8ac8583f61da1edd5bdc681a9db722a937848b","head_commit":"0107291c4e5f2a8b9d3e6f1a7c8b2d4e5f6a7b8c"}
   ```

   The architect synthesizes scan results into the 9 output artifacts (see
   Outputs below) in a complete candidate directory,
   `<record>/.aidlc-engine/codekb-stage-<repo>/`. `codekb-publish` then swaps it
   into the store, with the snapshot's values passed back:

   ```text
   aidlc engine workspace codekb-publish --repo shop-api \
     --staged <record>/.aidlc-engine/codekb-stage-shop-api/ \
     --paths ./ --expect-store none \
     --expect-source git:bc8ac8583f61da1edd5bdc681a9db722a937848b --json
   ```

   It refuses with `CODEKB_STORE_CHANGED` when another intent published to
   the store after the snapshot (re-read the store, re-merge, take a fresh
   snapshot and retry). Under Guard Policy strict it also refuses with
   `CODEKB_SOURCE_CHANGED` when the code changed after the snapshot (scan
   again); under relaxed or off it publishes the scan as taken and returns a
   change notice.

4. **Prepare Completion** -- Verify all nine artifacts exist. Do not edit
   `aidlc-state.md`; lifecycle completion belongs to the report after the gate.

5. **Present Completion & Request Approval** -- Open the gate with
   `aidlc-orchestrate.ts report --stage reverse-engineering --result
   awaiting-approval`, display all nine artifacts, then report the human's
   approved/rejected outcome through the same engine command.

### Outputs

All 9 artifacts for each repository are written to
`aidlc/spaces/<active-space>/codekb/<repo>/`, using the exact directory printed
by `aidlc engine workspace codekb --repo <repo>`:

| #  | File                             | Contents                                                    |
|----|----------------------------------|-------------------------------------------------------------|
| 1  | `business-overview.md`           | Business domain, purpose, key functionality                 |
| 2  | `architecture.md`                | System architecture, patterns, component relationships (with Mermaid diagrams). MUST include Interaction Diagrams section depicting how business transactions are implemented across components (sequence or flow diagrams). |
| 3  | `code-structure.md`              | Package/module organization, file classification, code patterns |
| 4  | `api-documentation.md`           | External and internal API surfaces, endpoints, contracts    |
| 5  | `component-inventory.md`         | Complete component list with responsibilities and dependencies; when the code has a user interface, a closing `## User Interface` section (UI library and version, shared components and where they are used, screen patterns, theme tokens), which Refined Mockups reads |
| 6  | `technology-stack.md`            | Languages, frameworks, libraries with versions              |
| 7  | `dependencies.md`                | External dependencies, internal cross-package dependencies  |
| 8  | `code-quality-assessment.md`     | Test coverage, linting, CI/CD, documentation quality, tech debt |
| 9  | `reverse-engineering-timestamp.md` | When RE was performed (date, commit hash if available, scope of analysis) |

### Approval Gate

Standard 2-option gate: **Approve** / **Request Changes**.

### Notes

- **Rerun guard:** This stage verifies each brownfield repository's recorded
  scope and fingerprint before the human chooses reuse or rescan.
- **Two-link pipeline:** The aidlc-developer-agent performs the raw code
  scan (link 1, the lead), then the aidlc-architect-agent synthesizes the scan
  into structured artifacts and writes them (link 2, the final link). This separation ensures the scan is thorough (developer
  perspective) and the synthesis is architecturally informed (architect
  perspective).
- In bugfix, refactor and security-patch it runs on brownfield work, to
  understand the code being fixed or changed; on greenfield work creation sets
  it to SKIP, as in every scope.
- The 9 artifacts produced here are consumed by Requirements Analysis (2.3),
  User Stories (2.4), Domain Design (2.6), and Units Generation (2.7).
- The `architecture.md` artifact must include Interaction Diagrams showing how
  business transactions are implemented across components, using sequence or
  flow diagrams.

---

## Stage 2.2: Practices Discovery

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.2                                                                    |
| Condition        | CONDITIONAL -- always rerun for freshness on EXECUTE scopes            |
| Lead Agent       | aidlc-pipeline-deploy-agent                                                  |
| Support Agents   | aidlc-quality-agent, aidlc-developer-agent, aidlc-devsecops-agent                        |
| Mode             | subagent (lead draft → three mutually blind spokes → human interview → lead integration; no spokes when collaborators are off) |
| Completion Emoji | (uses stage-protocol.md completion template)                           |

### Purpose

Practices Discovery is the only stage in AI-DLC that writes to both rows of
the two-axis configuration model. It discovers a team's way of working,
walking-skeleton stance, testing posture, deployment cadence, and code-style
rules. Brownfield runs use repository and Reverse Engineering evidence;
greenfield runs seed the lead draft from active-space `org.md`. Both use the
same subagent hub-and-spoke: pipeline-deploy lead draft, mutually blind
quality/developer/devsecops contributions, human interview, then lead
integration. After the human approves at the affirmation gate, the content is
promoted into `aidlc/spaces/<active-space>/memory/team.md` and `project.md`
before the stage reports approval.

### Inputs

- `<record>/aidlc-state.md` (project type)
- Brownfield only: reverse-engineering's 9 artifacts from
  `aidlc/spaces/<active-space>/codekb/<repo>/` (business-overview,
  architecture, code-structure, api-documentation, component-inventory,
  technology-stack, dependencies, code-quality-assessment,
  reverse-engineering-timestamp)
- `aidlc/spaces/<active-space>/memory/{org,team,project}.md` (defaults and prior affirmations)
- `.claude/knowledge/aidlc-pipeline-deploy-agent/branching-strategies.md` (lead-agent KB)

### Outputs

Four lead artifacts plus three spoke contributions are written to
`<record>/inception/practices-discovery/`:

- `team-practices.md` -- descriptive, team-voice prose. Five sections matching
  `team.md` headings: Way of Working, Walking Skeleton, Testing Posture,
  Deployment, Code Style. Way of Working carries the
  `Integration branch: <branch>` line team work reads and, for each other repo
  of the work whose branch is not its default, an
  `Integration branch (<repo>): <branch>` line, and, when the team's
  answer says how changes reach that branch, the
  `Changes reach main: by pull request|by direct push` line the share question
  reads; where the work's code
  is in repos of its own and this checkout is on another branch, the gate
  says which branch Approve names for AI-DLC's records and plan
  (`practicesBranchOffCheckout` in `aidlc-unit.ts`). Testing Posture carries
  structured `Methodology: tdd|bdd|atdd|test-after|custom` and `Ordering: ...`
  bullets;
  coverage/tooling/scope notes remain additional prose. The Methodology value
  is one of those five and nothing else, with its reasons in a separate
  `Methodology evidence:` bullet: the gate does not open on a value Code
  Generation could not read, and `practices-promote` splits a value given with
  its reasons ("test-after (because ...)") into the bare value and that bullet
  before it writes `team.md`. Reasons that name a second methodology describe a
  mix, which is `custom`, so that value is never split.
- `discovered-rules.md` -- corrective, agent-facing. Two sections: Mandated
  (`ALWAYS …` rules) and Forbidden (`NEVER …` rules).
  Each rule is one list item, and only those list items are rules
  (`practicesRulesToAdd` in `aidlc-state.ts`): the gate's line names the ones
  Approve adds to `project.md`, and `practices-promote` writes exactly those.
- `evidence.md` -- per-agent finding summary; freshness trail for re-runs.
- `practices-discovery-timestamp.md` -- run timestamp + commit hash.
- `contributions/aidlc-{quality,developer,devsecops}-agent.md` -- one
  identity-marked contribution from each mutually blind spoke (none when
  collaborators are off); these files are
  engine-checked completion evidence.

On affirmation, content is promoted to:

- `aidlc/spaces/<active-space>/memory/team.md` -- section-replace via `replaceSection` (re-runs
  overwrite section content rather than accumulate).
- `aidlc/spaces/<active-space>/memory/project.md` -- append-under-heading
  via `appendUnderHeading` (rules accumulate; date stamps distinguish them).

A heading either file lacks is added at its end first (`ensureHeading`), so the
save also works in a space made by `space create`, whose `team.md` and
`project.md` start as one line, and in a file a team trimmed by hand.

### Steps

1. **Classify Inputs** -- Read `aidlc-state.md` to classify greenfield vs
   brownfield and resolve the active space. Brownfield loads Reverse
   Engineering artifacts and repository evidence. Greenfield loads defaults
   from `memory/org.md`. A re-run also loads prior `team.md` and `project.md`.
2. **Lead Draft** -- Dispatch `aidlc-pipeline-deploy-agent`. It writes the
   initial `team-practices.md`, `discovered-rules.md`, and `evidence.md`.
   Brownfield drafts from observed evidence; greenfield drafts from org
   defaults and clearly marks every unconfirmed assumption.
3. **Three Mutually Blind Spokes** -- In one parallel batch, dispatch
   `aidlc-quality-agent`, `aidlc-developer-agent`, and
   `aidlc-devsecops-agent` against the lead draft. Briefs contain the draft
   paths but no other spoke's output. Each writes its own identity-marked
   contribution file under `contributions/`; it does not edit the lead's
   artifacts.
4. **Human Interview** -- Present structured questions after all three spokes
   return. Brownfield asks evidence gaps and policy judgments; greenfield asks
   all five practice areas with org defaults as suggestions. Re-runs pre-fill
   prior affirmed statements.
5. **Lead Integration** -- Dispatch the pipeline-deploy lead again with the
   draft, all three contribution paths, and the interview answers. The lead
   alone integrates the final artifacts and emits `PRACTICES_DISCOVERED`.
   Mixed cadences use `Methodology: custom` so Code Generation preserves the
   explicit ordering rather than coercing the answer into TDD.
6. **Open the Affirmation Gate** -- Call `aidlc-orchestrate.ts report --stage
   practices-discovery --result awaiting-approval` before asking. Present the
   drafts with exactly two options: **Approve** / **Request Changes**. A
   Request Changes response is reported through `--result rejected`; no
   promotion occurs.
7. **Promote After Human Approval** -- Only after the human chooses Approve,
   run the deterministic promotion into active-space `team.md` and
   `project.md`:

   ```text
   aidlc engine state practices-promote \
     --team-practices <record>/inception/practices-discovery/team-practices.md \
     --discovered-rules <record>/inception/practices-discovery/discovered-rules.md \
     --affirming-user '<user>'
   ```

   It writes `project.md` first and `team.md` second and emits
   `PRACTICES_AFFIRMED`. If promotion fails, it emits `PRACTICES_OVERRIDE`,
   leaves the stage `[?]` with the gate open, and does not report approval.
   A link on the way to either file (the `memory` folder or a folder above
   it, or the file itself, dangling or not), or a hardlinked file, fails the
   promotion before either file is written.
8. **Verify Receipt, Then Report** -- Successful promotion atomically records
   `Practices Affirmed Timestamp` and the matching `PRACTICES_AFFIRMED` audit
   receipt. Then call
   `aidlc-orchestrate.ts report --stage practices-discovery --result
   approved --user-input "Approve"`. The engine verifies all three
   contribution files (none when collaborators are off) and the current-attempt receipt before completing and
   routing.

### Approval Gate

Standard 2-option gate: **Approve** / **Request Changes**. Approve is held
open while promotion runs; only after promotion and the affirmed timestamp
succeed may the conductor report
`--result approved --user-input "Approve"`. Promotion failure leaves the
gate open and the stage incomplete.

### Notes

- The promotion replaces each `team.md` section's body and keeps its heading
  (`replaceSection` in `.claude/tools/aidlc-markdown.ts`), so a re-run does not
  pile up duplicates the way `appendUnderHeading` would.
- `org.md` and `team.md` share one Title Case heading set
  (`## Way of Working`, `## Walking Skeleton`, `## Testing Posture`,
  `## Deployment`, `## Code Style`). The stage reads each section from
  `org.md` via `extractMarkdownSection` with the matching Title Case
  heading and section-replaces the same heading in `team.md`.
- Code Generation's deterministic posture resolver reads the structured
  Testing Posture fields independently from coverage, tooling, and scope notes.
  A project-only coverage note therefore specializes the team section without
  erasing its methodology.
- On resume, keep the lead draft and every existing contribution file.
  Dispatch only the missing spokes among the directive's `support_agents`
  (none when collaborators are off), then continue with the interview and lead
  integration. Do not repeat completed support work.
- Contribution evidence is mandatory for the support agents the stage ran
  with. Approval is refused if any of their contributions is missing or has
  the wrong identity marker; a stage that ran lead-only owes no contribution
  files.

---

## Stage 2.3: Requirements Analysis

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.3                                                                    |
| Condition        | ALWAYS -- depth adapts to complexity                                   |
| Lead Agent       | aidlc-product-agent                                                          |
| Support Agents   | (none)                                                                 |
| Mode             | inline                                                                 |
| Completion Emoji | :mag:                                                                  |

### Purpose

Requirements Analysis transforms the user's intent and any reverse-engineered
codebase understanding into formal, structured requirements. It assesses the
request for clarity, type, scope, and complexity; determines the appropriate
depth; extracts what is already known; runs a completeness analysis across six
dimensions; generates clarifying questions; and produces a formal requirements
document.

This stage always executes but adapts its depth based on project complexity:
minimal for clear/narrow scope, standard for moderate scope, comprehensive for
large scope with significant unknowns.

### Inputs

- Reverse Engineering artifacts from Stage 2.1
  (`aidlc/spaces/<active-space>/codekb/<repo>/`), if brownfield
- The authoritative project description from the `project-description`
  utility (never rebuilt from an audit `Request`)
- Intent statement and scope document from Ideation, and team practices from
  Practices Discovery, when those stages ran

### Steps

1. **Load Prior Context** -- If brownfield: read RE artifacts from
   `aidlc/spaces/<active-space>/codekb/<repo>/`. Read the project description
   with `project-description`.

2. **Analyze User Request** -- Assess the request for:
   - **Clarity**: How well-defined is the request?
   - **Type**: New feature, enhancement, refactoring, bug fix, migration
   - **Scope**: Single component, multi-component, system-wide
   - **Complexity**: Simple, standard, complex

3. **Determine Depth**

4. **Assess Current Requirements** -- Extract and organize what is already
   known from the user's input: explicit functional requirements, implied
   non-functional requirements, constraints and assumptions, business context
   and goals.

5. **Completeness Analysis** -- Evaluate coverage across six dimensions:
   1. Functional requirements -- core behaviors, features, use cases
   2. Non-functional requirements -- performance, security, scalability,
      reliability, observability
   3. User scenarios -- user workflows, edge cases, error scenarios
   4. Business context -- goals, success metrics, stakeholders, constraints
   5. Technical context -- integration points, platform requirements,
      technology constraints
   6. Quality attributes -- maintainability, testability, accessibility,
      usability

   Identify gaps in each dimension. At Standard and Comprehensive depth, the
   User scenarios dimension is swept with the product agent's
   `corner-checklist.md`: each component the request names is crossed with
   the edge conditions it touches (empty, missing, partial failure, two copies
   of one fact, and so on), and every condition that applies lands in
   `requirements.md` as a requirement, an assumption with its reason, or an
   out-of-scope item. A corner becomes a question only when it depends on a
   fact about the user's world the agent cannot know. Minimal depth does not
   load the checklist.

6. **Generate Clarifying Questions** -- PROACTIVE: always generate clarifying
   questions unless requirements are exceptionally clear and complete across
   all six dimensions. Create
   `<record>/inception/requirements-analysis/requirements-analysis-questions.md`
   using the `[Answer]:` tag format. Include context-appropriate questions with
   A-E options (A-D on Claude Code, A-C on Codex). Every ordinary clarifying question must end with `X. Other (please specify)` as
   the final option. All `[Answer]:` tags left blank.

7. **Collect and Analyze Answers** -- Read the questions file, confirm all
   `[Answer]:` tags are filled. If any are blank, present unanswered questions
   via AskUserQuestion and write answers back. Do NOT proceed with partial
   answers. Run:
   - MANDATORY ambiguity detection: scan all responses for vague language
     ("mix of", "not sure", "depends")
   - Contradiction check between answers
   - Missing detail identification

8. **Follow-Up Questions** -- If ANY ambiguity, vagueness, or contradictions
   found, create follow-up questions targeting the specific issues. Resolve
   all ambiguities before proceeding.

9. **Generate Requirements** -- Create
    `<record>/inception/requirements-analysis/requirements.md` containing:
    - Intent analysis -- what the user is trying to achieve (goals, not just
      features)
    - Functional requirements -- organized by feature area or domain. Give
      every requirement a stable `FR{n}` ID (for example `FR1`) and every
      sub-requirement an `FR{n}.{m}` ID (for example `FR1.2`)
    - Non-functional requirements -- performance, security, scalability,
      reliability, and observability targets, each with a stable `NFR{n}` ID
    - Constraints -- technical, business, organizational
    - Assumptions -- documented with rationale
    - Out of scope -- explicitly excluded items
    - Open questions -- remaining uncertainties for later stages

10. **Prepare Completion** -- Verify the requirements artifacts. Do not edit
    `<record>/aidlc-state.md`; the engine owns completion and routing.

11. **Present Completion & Request Approval** -- Display completion message
    with :mag: emoji and review path. The approval gate has two variants:

    **If User Stories is set to SKIP in the execution state:** 3-option gate:
    Approve / Request Changes / Approve, and add User Stories next (include the
    currently skipped User Stories stage and start it). On that pick, run
    `aidlc engine orchestrate next --add user-stories` and follow its step, which
    names the report that records the approval; do not edit the checkbox directly.
    A request to add User Stories with no approval in it is the same
    `next --add`, with the gate asked once more.

    **If User Stories is NOT set to SKIP:** Standard 2-option gate: Approve /
    Request Changes.

### Outputs

All artifacts written to `<record>/inception/requirements-analysis/`:

| File                                 | Contents                                                |
|--------------------------------------|---------------------------------------------------------|
| `requirements.md`                    | Formal requirements: intent analysis, functional/non-functional requirements, constraints, assumptions, out-of-scope, open questions |
| `requirements-analysis-questions.md` | Clarifying questions with `[Answer]:` tags (input artifact) |
| `traceability.json`                  | The FR and NFR IDs `requirements.md` defines, spelled as it spells them, each with its `kind` and, for a sub-requirement, the requirement it belongs to (`of`); later stages trace from this list |

### Approval Gate

Conditional gate format:

- **If User Stories is skipped:** 3-option gate -- **Approve** / **Request
  Changes** / **Approve, and add User Stories next**
- **If User Stories is not skipped:** Standard 2-option gate -- **Approve** /
  **Request Changes**

### Notes

- This is the most detailed question-and-answer stage in the workflow. It
  enforces mandatory ambiguity detection and will not proceed with partial or
  vague answers.
- Depth scales with complexity: minimal for bugfix/poc, standard for feature,
  comprehensive for enterprise.
- For bugfix scope, this stage captures the bug description at minimal depth.
- For infra scope, this stage captures infrastructure requirements.
- The requirements document produced here is consumed by User Stories (2.4),
  Refined Mockups (2.5), Domain Design (2.6), Units Generation (2.7),
  Contract Design (2.8), and Delivery Planning (2.9).

---

## Stage 2.4: User Stories

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.4                                                                    |
| Condition        | CONDITIONAL -- execute for user-facing features, multiple personas, complex business logic, or cross-team work |
| Lead Agent       | aidlc-product-agent                                                          |
| Support Agents   | aidlc-design-agent, aidlc-developer-agent, aidlc-quality-agent               |
| Mode             | mob (lead only when collaborators are off)                             |
| Completion Emoji | :books:                                                                |

### Purpose

User Stories translates formal requirements into user-centered stories that
define the "who, what, and why" of each feature. The stage follows a two-part
structure: PART 1 creates a story plan with clarifying questions, and PART 2
generates the actual stories and personas. The plan and stories are presented
together at the completion gate for combined review.

This stage is the mob-elaboration showcase (mode: mob): the Product Manager
leads, and the design, developer, and quality agents are dispatched as
independent collaborators against the lead's draft - blind round, integrate,
one bounded objection round - with the Product Leader reviewing afterwards.
The aidlc-design-agent's user-experience perspective is a deliberate addition
not in the upstream reference.

### Inputs

- `<record>/inception/requirements-analysis/requirements.md`
- RE artifacts from Stage 2.1
  (`aidlc/spaces/<active-space>/codekb/<repo>/`),
  if brownfield

### Steps

1. **Load the Lead Persona** -- The step carries the aidlc-product-agent
   persona (`lead_persona`); read its knowledge from
   `.claude/knowledge/aidlc-product-agent/`. The support agents (design,
   developer, quality) are NOT loaded inline - this is a mob stage; they are
   dispatched as independent collaborators during generation.

2. **Validate User Stories Are Needed** -- Assess whether user stories add
   value for this project:
   - **Execute if**: user-facing features, multiple user personas, complex
     business logic, cross-team coordination needed
   - **Skip if**: pure refactoring, isolated bug fixes, infrastructure-only,
     developer tooling

   Create `<record>/inception/user-stories/user-stories-assessment.md`
   documenting: decision (Execute or Skip), rationale, factors considered,
   key value areas (if executing) or alternative coverage (if skipping).

   If skipping, call `aidlc-orchestrate.ts report --stage user-stories
   --result skipped --reason '<reason from the assessment>'`. The engine
   records `[S]` and routes before artifact or ensemble-evidence checks.

3. **Load Prior Context** -- Read
   `<record>/inception/requirements-analysis/requirements.md`. If brownfield,
   read relevant RE artifacts from
   `aidlc/spaces/<active-space>/codekb/<repo>/`.

**PART 1: Planning**

4. **Create Story Plan with Questions** -- Create
   `<record>/inception/user-stories/user-stories-questions.md` containing:
   - Persona development approach (who are the users, what are their goals)
   - Story format using INVEST criteria (Independent, Negotiable, Valuable,
     Estimable, Small, Testable)
   - Story prioritization using MoSCoW priority (Must Have / Should Have /
     Could Have / Won't Have). The MVP boundary is formally decided during
     Delivery Planning; story priorities inform that decision.
   - Breakdown approach options (by feature, persona, workflow, domain area,
     or epic)
   - Embedded questions using `[Answer]:` tag format for user input on
     personas and story granularity

5. **Collect Answers** -- Collect answers following stage-protocol.md section 3
   question flow (collect answers, write back to
   file).

6. **Analyze Answers** -- MANDATORY ambiguity analysis: scan all responses for
   vague language ("mix of", "not sure", "depends"). Check for
   contradictions. Identify missing details. Create follow-up questions if ANY
   ambiguity found.

7. **Present Plan and Generate** -- Present the story plan summary (persona
   count, story count, breakdown approach) inline. Then immediately proceed to
   PART 2. The user reviews and approves the combined output (plan + generated
   stories) at the completion gate.

   If the user interjects with feedback before generation completes, treat it
   as a revision request and update the plan before continuing generation.

**PART 2: Generation**

8. **Execute Plan -- Generate Stories and Personas via the Mob**:

   **Lead draft.** The aidlc-product-agent first drafts
   `<record>/inception/user-stories/personas.md`:
   - User persona definitions (name, role, goals, pain points, context)
   - Persona relationships and priority ranking

   and `<record>/inception/user-stories/stories.md`:
   - User stories in standard format: "As a [persona], I want [goal], so that
     [benefit]"
   - Acceptance criteria for each story
   - Story priority (Must Have / Should Have / Could Have / Won't Have)
   - Story dependencies and relationships
   - INVEST compliance notes

   **Mutually blind support contributions.** Dispatch aidlc-design-agent,
   aidlc-developer-agent, and aidlc-quality-agent in one parallel round against
   the lead draft. Each brief contains the draft, Q&A, and requirements paths,
   but no sibling contribution. Each support agent writes its identity-marked
   file under
   `<record>/inception/user-stories/contributions/<agent-slug>.md`.

   **Lead integration.** The aidlc-product-agent integrates all three
   contributions into `personas.md` and `stories.md` before the completion
   gate. Judgment calls go to the human mid-stage; knowledge disputes get one
   bounded objection round. Maintained dissent is quoted at the gate.

9. **Prepare Completion** -- Verify the mob artifacts and all three
   collaborator contribution files. Do not edit state; report the gate outcome
   through `aidlc-orchestrate.ts`.

10. **Present Completion & Request Approval** -- Display completion message
    with :books: emoji, summary of personas and stories produced, and review
    path. Standard 2-option approval gate: Approve (continue to next stage) /
    Request Changes.

### Outputs

All artifacts written to `<record>/inception/user-stories/`:

| File                           | Contents                                                     |
|--------------------------------|--------------------------------------------------------------|
| `stories.md`                   | User stories with acceptance criteria, priority, dependencies, INVEST notes |
| `personas.md`                  | User persona definitions, relationships, priority ranking    |
| `user-stories-assessment.md`   | Execute/skip decision with rationale and factors considered   |
| `traceability.json`            | Every `FR` and `NFR` ID from `requirements.md` (a requirement with sub-requirements through its `FR{n}.{m}` IDs) mapped to stories (`OK`), or marked `Deferred` with a named downstream stage or `N/A` with a justification; checked by the `traceability` sensor |
| `user-stories-questions.md`    | Story plan with clarifying questions using `[Answer]:` tags (input artifact) |
| `contributions/aidlc-{design,developer,quality}-agent.md` | Mutually blind support contributions integrated by the lead before the gate |

### Approval Gate

Standard 2-option gate: **Approve** (continue to next stage) / **Request
Changes**.

### Notes

- Skip conditions: pure refactoring, isolated bug fixes, infrastructure-only,
  developer tooling.
- The two-part structure (plan then generate) allows the user to influence the
  story decomposition approach before stories are written.
- User story priorities (MoSCoW) inform but do not determine the MVP boundary.
  The formal MVP boundary is set during Delivery Planning (Stage 2.9).
- The `user-stories-assessment.md` artifact is always produced, even when the
  stage is skipped, to document the rationale.
- With collaborators on, the three identity-marked contribution files are
  mandatory ensemble evidence; approval is refused until the lead has
  integrated all three. A lead-only run owes none.
- Stories produced here are consumed by Refined Mockups (2.5), Domain
  Design (2.6), Units Generation (2.7), Delivery Planning (2.9), and
  Functional Design (3.1), which traces each Unit's acceptance criteria.
- The aidlc-design-agent support adds a UX view to the stories.

---

## Stage 2.5: Refined Mockups & UX Design

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.5                                                                    |
| Condition        | CONDITIONAL -- execute when user-facing UI exists; for APIs, refine interaction diagrams |
| Lead Agent       | aidlc-design-agent                                                           |
| Support Agents   | aidlc-product-agent (validates against stories)                              |
| Mode             | inline                                                                 |
| Completion Emoji | :art:                                                                  |

### Purpose

Refined Mockups evolves the rough concept wireframes from Ideation Stage 1.6
into mid-to-high fidelity mockups informed by formal requirements and user
stories. It produces detailed interaction specifications, design system
mappings, responsive behavior definitions, and accessibility compliance
checklists.

For non-UI initiatives (API-only, backend), the stage refines interaction
diagrams into an API developer experience specification.

When Stage 1.6 (Rough Mockups) did not run, as in classic and workshop, it
designs the refined mockups from the stories and requirements.

### Inputs

- Rough mockups from Stage 1.6 (`<record>/ideation/rough-mockups/`), if
  exists
- User stories from Stage 2.4 (`<record>/inception/user-stories/`)
- Requirements from Stage 2.3
  (`<record>/inception/requirements-analysis/`)
- On brownfield, the `## User Interface` section of Reverse Engineering's
  `component-inventory.md` when it has one (optional, `conditional_on: brownfield`)
- The team's documents, through the `documents.md` card every Inception stage
  reads
- Design and brand rules in memory, and design-system guides in shared or
  design-agent knowledge

### Steps

1. **Load Prior Context** -- Read rough mockups from
   `<record>/ideation/rough-mockups/` (if exists). Read user stories from
   `<record>/inception/user-stories/`. Read requirements from
   `<record>/inception/requirements-analysis/`. The design sources are the
   documents card, the design rules in memory, and on brownfield the UI
   section of the component inventory when it has one.

2. **Generate Clarifying Questions** -- Ask only what needs the person's
   judgement: what the team's documents answer goes into the stage protocol's
   first question, "What your documents already answer", for the person to
   confirm; what memory rules and the existing code settle (UI library,
   components, tokens, the accessibility baseline) is stated with its source,
   not asked; and a conflict between sources is asked. Create
   `<record>/inception/refined-mockups/refined-mockups-questions.md` with
   questions covering:
   - For each story whose interaction has more than one reasonable shape,
     which of two or three layout options built from the named components
     (such as an inline table row, a guided form page, a side drawer) fits
     what the person meant
   - What each screen does in its states (loading, empty, error, success,
     partial), such as what a failed save keeps
   - Design-system, brand, or accessibility-level choices no source settles
   - Responsive breakpoints needed
   - For APIs: developer experience requirements

   Follows stage-protocol.md question flow.

3. **Collect and Analyze Answers** -- Validate design decisions against user
   stories and requirements for consistency.

4. **Generate Artifacts** -- Create mid-to-high fidelity mockups (per user
   story/screen), interaction specification document, design system mapping,
   responsive behavior specification, and accessibility compliance checklist.
   Each experience decision gets a `UX{x}.{y}.{n}` ID keyed to its story, or
   `UX0.0.{n}` for an app-wide one every UI Unit owes, and its source: an
   answer (`[Q<n>]`), a document by its name on the documents card, a memory
   rule, or `[assumption]`. The `traceability` sensor checks at this stage's
   gate that each ID names a story `stories.md` has, or is app-wide.
   Design-system rows separate where a component is observed in the code from
   the standard it follows. When the work has screens to show, also write
   `mockups-preview.html` (an optional output): one self-contained HTML file
   (inline CSS and SVG) showing each decided screen in each state, linked so
   the person can click through them with in-page anchors and CSS `:target`
   (no script), labelled with its `UX` IDs. Its head opens with a fixed
   Content-Security-Policy tag (`default-src 'none'; style-src
   'unsafe-inline'; img-src data:`), however a formatter lays the tag out, so
   the browser runs no script and loads nothing from elsewhere; the review
   request refuses a preview without it. API-only work has no preview: its
   example requests and responses are in the Markdown outputs.
   For non-UI initiatives, create API developer experience specification.

5. **Prepare Completion** -- Verify the refined-mockup artifacts. Do not edit
   state; report the gate outcome through `aidlc-orchestrate.ts`.

6. **Present Completion & Request Approval** -- Display completion message
   with :art: emoji, pointing the person at `mockups-preview.html` when it
   was written. Standard
   approval gate (Approve / Request Changes).

### Outputs

All artifacts written to `<record>/inception/refined-mockups/`:

| File                            | Contents                                                    |
|---------------------------------|-------------------------------------------------------------|
| `mockups.md`                    | Mid-to-high fidelity mockups per user story/screen          |
| `interaction-spec.md`           | Interaction patterns, state management, transitions; one `UX` ID (story-keyed `UX{x}.{y}.{n}`, or app-wide `UX0.0.{n}`) and source per experience decision, traced by Code Generation |
| `design-system-mapping.md`      | Component mapping to design system / component library       |
| `accessibility-checklist.md`    | WCAG compliance checklist and requirements                   |
| `mockups-preview.html`          | Optional: a self-contained, clickable preview of each decided screen in its states, when the work has screens; approved and fingerprinted with the other outputs when written |
| `refined-mockups-questions.md`  | Clarifying questions with `[Answer]:` tags (input artifact)  |

### Approval Gate

Standard 2-option gate: **Approve** / **Request Changes**.

### Notes

- Runs for user-facing UI; for an API it refines interaction diagrams into an
  API developer experience specification. When Rough Mockups did not run
  (classic, workshop), it designs from the stories and requirements instead.
- For mvp scope, this stage executes only if the project has UI.
- The mockups, interaction specification, design-system mapping, and
  accessibility checklist are optional declared inputs to Construction's
  Functional Design (3.1), Code Generation (3.5), and Build and Test (3.7), so
  their plans, workers, and reviewers receive the approved experience when
  this stage ran; Functional Design also reads the preview.
- The accessibility checklist provides testable criteria that feed into Build
  and Test (3.7).

---

## Stage 2.6: Domain Design

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.6                                                                    |
| Condition        | CONDITIONAL -- execute when new components or services are needed; skip for modifications to existing components only |
| Lead Agent       | aidlc-architect-agent                                                        |
| Support Agents   | aidlc-aws-platform-agent, aidlc-design-agent                                |
| Mode             | inline                                                                 |
| Completion Emoji | :building_construction:                                                |

### Purpose

Domain Design identifies the **logical building blocks** of the system — the
components you write code for. A component is a bounded piece of software with
its own business logic, entities, and lifecycle (code you write, not
infrastructure you deploy). This stage captures each component's behaviour,
its dependencies and dependents, and the entities it owns, plus the rationale
for each boundary. It does NOT decide deployment topology (that is Units
Generation) or tech stack / NFR patterns (later stages).

The aidlc-aws-platform-agent provides supporting perspective on managed-service
dependencies; the aidlc-design-agent contributes UI component structure.

### Inputs

- `<record>/inception/requirements-analysis/requirements.md`
- `<record>/inception/user-stories/stories.md` (if produced)
- RE artifacts from Stage 2.1 (especially `architecture.md`,
  `component-inventory.md`, `dependencies.md`), if brownfield

### Steps

1. **Load Prior Context** -- Read requirements, user stories (if produced),
   and RE artifacts (if brownfield, especially architecture.md,
   component-inventory.md, dependencies.md). Scope context comes from
   `<record>/aidlc-state.md`.

2. **Create Design Plan with Questions** -- Create
   `<record>/inception/domain-design/domain-design-questions.md`
   with context-appropriate questions using `[Answer]:` tag format covering:
   - Component boundary decisions
   - Architectural style preferences (if not already decided)
   - Service communication patterns (sync vs. async, REST vs. gRPC vs.
     events)
   - Data ownership and storage strategy
   - Integration approach with existing components (brownfield)
   - UI component structure (if user-facing, informed by UX designer
     perspective)

3. **Collect and Analyze Answers** -- Collect answers following
   stage-protocol.md section 3 question flow. MANDATORY ambiguity analysis:
   scan for vague language, contradictions, missing details. Create follow-up
   questions if ANY ambiguity found. Resolve all ambiguities before proceeding.

4. **Generate the Component Catalogue** -- Create the single consolidated
   `components.md` (see Outputs below): a fenced `yaml` catalogue (source of
   truth) plus the derived human view (mermaid diagram + summary/ownership/
   rationale tables).

5. **Prepare Completion** -- Verify the design artifacts. Do not edit state;
   report the gate outcome through `aidlc-orchestrate.ts`.

6. **Present Completion & Request Approval** -- Display completion message
   with :building_construction: emoji, summary of design artifacts, key
   architectural decisions highlighted, and review path. Standard 2-option
   approval gate: Approve / Request Changes. When the plan skips Units
   Generation and that stage is pending, a third option is offered: Approve,
   and add Units Generation next. That pick runs
   `aidlc engine orchestrate next --add units-generation` and its step, which
   names the report that records the approval; it never edits the state checkbox
   directly.

### Outputs

The artifacts written to `<record>/inception/domain-design/`:

| File                              | Contents                                                  |
|-----------------------------------|-----------------------------------------------------------|
| `components.md`                   | Fenced `yaml` component catalogue (source of truth): each component's `behaviour`, `responsibilities`, `depends_on`/`dependents`, `external_dependencies`, and owned `entities` (with `identifier`, attributes, and cross-component `references`). Followed by the derived human view: mermaid Component Diagram, Component Summary, Entity Ownership, External Dependencies, and Rationale tables |
| `decisions.md`                    | The ADR log — architecture decision records capturing key design decisions and their rationale |
| `traceability.json`               | Coverage table mapping each upstream `USx.y` (or fallback `FR`, a requirement with sub-requirements through its `FR{n}.{m}` IDs) to the component or entity in `components.md` that realizes it; validated by the `traceability` sensor |

Additionally, a questions file is created as input:

| File                                      | Contents                                        |
|-------------------------------------------|-------------------------------------------------|
| `domain-design-questions.md`         | Design questions with `[Answer]:` tags          |

### Approval Gate

Conditional gate format:

- **If the plan skips Units Generation and that stage is pending:** 3-option gate --
  **Approve** / **Request Changes** / **Approve, and add Units Generation
  next**, which includes the skipped stage via
  `aidlc engine orchestrate next --add units-generation`
- **Otherwise:** Standard 2-option gate -- **Approve** / **Request Changes**

### Notes

- Skip condition: changes are modifications to existing components only, with
  no new components or services needed.
- Boundary rationale (and any Alternatives Rejected) is captured in the
  Rationale section of `components.md`, and architectural decisions are
  logged in `decisions.md` (the ADR log).
- The design artifacts produced here are the primary input for Units Generation
  (2.7) and directly inform Construction stages (Functional Design 3.1, Code
  Generation 3.5).
- For brownfield projects, the design must account for integration with
  existing components documented in the RE artifacts.

---

## Stage 2.7: Units Generation

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.7                                                                    |
| Condition        | ALWAYS -- produces the dependency DAG that Stage 2.9 consumes for Bolt sequencing; travels with 2.9 in the compiled scope grid |
| Lead Agent       | aidlc-architect-agent                                                        |
| Support Agents   | aidlc-delivery-agent                                                         |
| Mode             | inline                                                                 |
| Completion Emoji | :wrench:                                                               |

### Purpose

Units Generation decomposes the domain design into discrete Units of
Work that drive the phased construction flow in the Construction phase. Each
Unit represents an independently implementable piece of the system (a
service, module, or deployable component). The stage produces the
`unit-of-work.md` file that Construction uses to determine what to build,
the dependency DAG (`unit-of-work-dependency.md`) that Stage 2.9 consumes
for Bolt sequencing, and the story map that ensures every user story (or every
functional requirement, when no stories are produced) is assigned to a Unit.

**Stage 2.7 produces the dependency DAG (topology). Stage 2.9 chooses the
economic path through it (the Bolt sequence).** 2.7 MUST NOT recommend an
implementation order or identify a critical path — those are 2.9's
economic-sequencing decisions.

This is a critical bridge stage between Inception's design work and
Construction's implementation work. The unit definitions, dependencies, and
story mappings produced here directly control how the Construction phase
executes.

The stage follows a two-part structure: PART 1 creates a decomposition plan
with clarifying questions and gets plan approval, and PART 2 generates the
actual unit artifacts.

### Inputs

- The component catalogue from Stage 2.6
  (`<record>/inception/domain-design/components.md`), if produced
- Brownfield code knowledge (`architecture.md` and `component-inventory.md`)
  when present
- `<record>/inception/requirements-analysis/requirements.md`
- `<record>/inception/user-stories/stories.md` (if produced)
- `<record>/inception/refined-mockups/mockups.md` and `interaction-spec.md`
  (if produced): the screens, controls and commands each need a Unit that
  builds them

### Steps

**PART 1: Planning**

1. **Load Prior Context** -- Read all artifacts from
   `<record>/inception/domain-design/` (the consolidated `components.md`
   component catalogue and the `decisions.md` ADR log), if produced. Read
   requirements. When Domain Design was skipped by design, use the requirements
   and existing code knowledge as the domain design; never invent the missing
   catalogue. Read user stories (if produced). Scope context comes from
   `<record>/aidlc-state.md`.

2. **Create Decomposition Plan with Questions** -- Create
   `<record>/inception/units-generation/units-generation-questions.md` with
   questions using `[Answer]:` tag format covering:
   - Unit boundary strategy (by service, by feature, by domain, by deployment
     target)
   - Unit granularity preference (coarse-grained vs. fine-grained)
   - Dependency ordering preferences (strict topological only, or allow
     parallelism between independent Units)
   - Integration points and contracts between Units (APIs, shared data, events)
   - Deployment model (monolithic deploy, independent deploy, hybrid)

   NOTE: Do NOT ask about implementation order priorities (value-first,
   risk-first, walking-skeleton-first). Those are economic-sequencing
   decisions that belong to Stage 2.9 Delivery Planning.

3. **Collect and Analyze Answers** -- Collect answers following
   stage-protocol.md section 3 question flow. MANDATORY ambiguity analysis:
   scan for vague language, contradictions, missing details. Create follow-up
   questions if ANY ambiguity found. Resolve all ambiguities before proceeding.
   The consolidated summary waits for Step 4.

4. **Get Plan Approval** -- Ask the plan approval as the last ordinary
   question, the next `## Q<n>` in `units-generation-questions.md`, before the
   Consolidated Summary Confirmation: summarize the approach (unit boundary
   strategy, estimated unit count, dependency structure, kind per unit).
   Options: Approve Plan / Revise Plan. With summary confirmation on, the
   summary comes after the approval and covers it, so the person confirms once
   and the stage's review accepts the questions file. A resumed stage asks a
   missing plan approval before the summary too.

**PART 2: Generation**

5. **Execute Plan -- Generate Unit Artifacts** -- Based on the approved plan,
   generate the 4 output artifacts (see Outputs below).

6. **Prepare Completion** -- Verify the unit artifacts and record the unit
   list for Construction. Do not edit state; report the gate outcome through
   `aidlc-orchestrate.ts`.

7. **Present Completion & Request Approval** -- Display completion message
   with :wrench: emoji, summary of units defined, dependencies mapped, stories
   assigned, and review path. Standard 2-option approval gate: Approve
   (continue to the next stage the engine names) / Request Changes.

### Outputs

All 4 artifacts written to `<record>/inception/units-generation/`:

| File                            | Contents                                                    |
|---------------------------------|-------------------------------------------------------------|
| `unit-of-work.md`               | Unit definitions (name, description, boundaries), responsibilities, deployment model per Unit (standalone/shared/embedded), relative complexity estimate (S/M/L/XL), unit kind (`service`/`spec`/`ui`/`packaging`/`library`, drives which construction design artifacts apply), implementation notes and constraints, and, when the work records repos, each Unit's likely repos (a repo, or a folder inside one big repo; a guide only) |
| `unit-of-work-dependency.md`    | Dependency DAG between Units (directed edges, cycle-free), integration points (APIs/shared data/events), parallel development opportunities (sets of Units with no dependency between them). Topology only, economic path-choice (recommended order, critical path) is 2.9's job. The fenced `yaml` edge block mirrors the DAG and may tag each unit with an optional `kind:` (see [Runtime graph](../13-runtime-graph.md) `bolt_dag.units[].kind`) and its likely repos as `repos:` (a guide; a name the work does not record is said once after the stage and kept as written) |
| `unit-of-work-story-map.md`     | One row per upstream item mapped to implementing Unit(s), keyed as the traceability enumeration is keyed (`USx.y` when `stories.md` is produced, and only `USx.y` rows are read; otherwise `FR`, a requirement with sub-requirements by its `FR{n}.{m}` IDs, plus optional `NFR` rows for any NFR the scope traces), cross-cutting rows spanning multiple Units, implementation order within each Unit, coverage verification (every enumerated ID assigned, every Unit has rows) |
| `traceability.json`             | Coverage table deriving the Unit set from the generated Unit artifacts and verifying every enumerated ID maps to its declared target Unit; validated by the `traceability` sensor |

Additionally, a questions file is created as input:

| File                                  | Contents                                          |
|---------------------------------------|---------------------------------------------------|
| `units-generation-questions.md`       | Decomposition questions with `[Answer]:` tags     |

### Approval Gate

Standard 2-option gate: **Approve** (continue to the next stage the engine
names) / **Request Changes**.

### Notes

- **This stage's output drives Construction.** The `unit-of-work.md` file
  defines the Units; `unit-of-work-dependency.md` is the DAG the Construction
  engine walks. New source-producing solo Unit workflows default to unit-major,
  serial execution with verified Unit checkpoints. When skeleton-on applies,
  the first resolved DAG Unit must form the smallest working integrated slice.
  Explicit stage-major choices and legacy, design-only, and team-owned paths
  remain valid; the Bolt plan cannot reorder the actual DAG.
- **2.7 is ALWAYS when in scope.** In the compiled scope grid, 2.7 and 2.9 travel
  together (both EXECUTE or both SKIP per scope). There is no single-unit
  skip condition at this stage — single-Unit flows still produce a trivial
  DAG.
- The two-part structure (plan then generate) allows the user to approve the
  decomposition strategy before Units are defined. Step 4 has an intermediate
  approval gate (Approve Plan / Revise Plan) separate from the final
  completion gate.
- The dependency DAG feeds 2.9's economic Bolt sequencing. 2.9 chooses a
  path through the DAG weighted by risk, value, and learning.
- The story map provides traceability: every user story (or every functional
  requirement, when no stories are produced) must be assigned to at least one
  Unit, and every Unit must have at least one row.
- With stories, a story whose row names only `library`, `spec` or `packaging`
  Units says how it is reached: `existing: <where>` when the product already
  has the place, `interface` when its caller is a developer or another system,
  in the `Reached through` column of its row or once as a `Reached through:`
  line. Otherwise the traceability check names it.
- When the stage runs again after Construction began, in team-owned
  Construction, a story whose row names only finished Units must have every
  acceptance criterion built or settled, as Build and Test's coverage reads it,
  or the traceability check names it.
- The aidlc-delivery-agent provides feasibility validation and prioritization input,
  ensuring the decomposition is practical from a delivery perspective.

---

## Stage 2.8: Contract Design

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.8                                                                    |
| Condition        | CONDITIONAL -- execute whenever there is a contract to pin: an inter-unit boundary or a public/external API; skip only a single self-contained unit with neither |
| Lead Agent       | aidlc-architect-agent                                                        |
| Support Agents   | aidlc-aws-platform-agent                                                    |
| Mode             | inline                                                                 |
| Completion Emoji | :handshake:                                                            |

### Purpose

Contract Design formalises the system's **formal contracts** so that units can
be built in parallel against a stable, agreed boundary. It runs after Units
Generation (2.7) has defined the units and their dependency DAG, and pins two
kinds of contract: the inter-unit boundaries (the sync/async/shared-store
mechanisms by which units integrate) and any public or external API the system
exposes. It produces a single `contract-summary.md` that downstream design and
construction stages read as the authoritative boundary reference.

### Inputs

- `<record>/inception/units-generation/unit-of-work.md` and
  `unit-of-work-dependency.md`
- `<record>/inception/domain-design/components.md`
- `<record>/inception/requirements-analysis/requirements.md`

### Outputs

- `contract-summary.md` -- the pinned inter-unit and external contracts.

### Notes

- Contract Design is skipped only for a single self-contained unit that has no
  inter-unit boundary and exposes no public/external API; a single unit that
  exposes a public API still runs it.
- `contract-summary` is consumed downstream by Delivery Planning, Functional
  Design, NFR Requirements, NFR Design, Infrastructure Design, and Code
  Generation as an optional shared-contract input.
- Unlike the other Inception design stages, Contract Design does not emit a
  `traceability.json`; it owns formal contracts rather than requirement
  coverage, so it does not contribute to the 2.9 phase-boundary traceability
  check.

---

## Stage 2.9: Delivery Planning

### Metadata

| Field            | Value                                                                  |
|------------------|------------------------------------------------------------------------|
| Phase            | Inception                                                              |
| Stage #          | 2.9                                                                    |
| Condition        | ALWAYS -- capstone Inception stage                                     |
| Lead Agent       | aidlc-delivery-agent                                                         |
| Support Agents   | aidlc-architect-agent (validates build order against architecture dependencies) |
| Mode             | inline                                                                 |
| Completion Emoji | :calendar:                                                             |

### Purpose

Delivery Planning is the capstone of the Inception phase. It plans the Bolt
sequence — the economic order in which Units of Work produced by Stage 2.7
should ship. Where Stage 2.7 is analytical (the dependency DAG the
Construction engine actually walks), Stage 2.9 is economic: it chooses a
path through the DAG weighted by risk, value, team capacity, and learning.
The engine does not consume `bolt-plan.md` for Unit grouping or runtime
order.

Per the canonical Glossary in `stage-protocol.md`, a **Bolt** is the
planned Construction delivery slice from this stage (2.9): one or more
Units with a Definition of Done, a confidence hypothesis, and ownership.
(Stages 3.7 build-and-test and 3.8 ci-pipeline run once at end across
all Units, not per-Bolt.)

Economic value cannot be derived from the DAG — AI agents can topologically
sort, but they cannot decide which Bolt validates the market hypothesis
fastest or which surfaces the scariest unknown before commitments compound.
That is a human value judgment captured in this stage.

This stage also runs the phase boundary verification check that validates
the integrity of all Inception artifacts before transitioning to
Construction.

**Important distinction:** This stage plans Bolt sequencing. It does NOT
decide which AI-DLC stages to run or at what depth -- that is handled by the
`/aidlc` skill's scope selection.

### Inputs

All Inception phase artifacts:

- Requirements from Stage 2.3 (`<record>/inception/requirements-analysis/`)
- User stories from Stage 2.4 (`<record>/inception/user-stories/`)
- Domain design from Stage 2.6, if produced
  (`<record>/inception/domain-design/`)
- Brownfield code knowledge (`architecture.md` and `component-inventory.md`)
  when present
- Units from Stage 2.7 (`<record>/inception/units-generation/`)
- Contract summary from Stage 2.8, if produced
  (`<record>/inception/contract-design/contract-summary.md`)
- Team formation from Stage 1.5
  (`<record>/ideation/team-formation/`), if exists

### Steps

1. **Load Prior Context** -- Read all Inception phase artifacts: requirements,
   user stories, domain design (if produced), units, the contract summary (if
   produced), and team formation (if exists). When Domain Design was skipped by
   design, use the requirements and existing code knowledge as the domain
   design; never invent the missing catalogue.

2. **Generate Clarifying Questions** -- Create
   `<record>/inception/delivery-planning/delivery-planning-questions.md`
   with questions covering:
   - Sequencing heuristic: risk-first, value-first, walking-skeleton-first,
     or hybrid
   - WSJF (Weighted Shortest Job First) scoring model and weightings if used
   - For eligible source-producing solo work with skeleton-on, the first DAG
     Unit as the smallest working integrated slice, its expected demo, and the
     real project check that will prove it
   - Bundling of Units of Work into Bolts
   - Definition of Done for each Bolt
   - Confidence hypothesis per Bolt — what will shipping it prove
   - Mob-to-Bolt assignment (references teams from 1.5 when available;
     AI-only when it did not run)
   - External dependencies (APIs, data, approvals) that gate specific Bolts
   - Key risk items to tackle earliest

   Follows stage-protocol.md question flow.

3. **Collect and Analyze Answers** -- Validate that the chosen Bolt
   sequence respects 2.7's dependency DAG (with aidlc-architect-agent input).
   Flag any deviation from topological order so it can be justified in the
   rationale artifact.

4. **Generate Artifacts** -- Create four artifacts in
   `<record>/inception/delivery-planning/`:
   - `bolt-plan.md` — the ordered sequence of Bolts; per-Bolt Units of
     Work, walking-skeleton marker, Definition of Done, confidence
     hypothesis, expected demo.
   - `team-allocation.md` — Bolt-to-mob assignments; Program Board analog
     when team count > 1.
   - `risk-and-sequencing-rationale.md` — the why behind the Bolt order:
     WSJF score, risk-first argument, walking-skeleton-first argument, or
     value-first argument.
   - `external-dependency-map.md` — gated items mapped to consuming Bolts
     (lightweight or empty when fully AI-contained).

5. **Phase Boundary Verification** -- Run Inception-to-Construction
   verification check:
   - Requirements to Stories to Architecture alignment
   - All stories trace to requirements
   - Architecture covers all stories
   - Write results to `<record>/verification/phase-check-inception.md`

6. **Prepare Completion** -- Verify the delivery and boundary-verification
   artifacts. Do not write the phase or stage state; the approval report owns
   the atomic Inception-to-Construction transition. Preserve a recorded
   iteration choice. Eligible new source-producing solo Unit workflows start
   unit-major and serial; an explicit swarm choice requires stage-major first,
   then `state set-construction-execution swarm`. Approval mode is a separate
   decision. Confirm the first integrated Unit when skeleton-on applies. For
   checkpoint-enabled work, propose a real project check from the scan and show
   **Use this command to verify each completed Unit?** with the exact command
   and **Approve** / **Request Changes**. Before presenting the command, write it
   to `<record>/verification-command.txt` using the harness's file-write
   tool (Write/edit), never a shell `echo` or heredoc. Repo-derived command text
   must never be interpolated into a shell line, where substitutions could run
   before approval. Both `log decision` and `log answer` take
   `--checkpoint verification-command --command-file verification-command.txt`
   and find the session they run in.
   Record the decision before asking and wait for the human's **Approve** /
   **Request Changes** reply, in that chat or a new one while it is the newest
   question asked. Record the answer with the same stage/checkpoint/command;
   only **Approve** authorizes the receipt. An unrelated reply, **Request
   Changes**, or a reply to another question does not. Never write `--details "Approve"` unless the human chose it; only then run
   `state set-construction-verification-command --command-file verification-command.txt`. **Request Changes** means
   propose another command. A yes that names another command in the same reply (for example
   "yes, but use npm run test:ci instead") is an **Approve** of the command they named: write it to
   `<record>/verification-command.txt`, then record the answer and set the command as above. Their reply is kept
   with it and they are not asked again, as long as it contains the command exactly, letter for letter and as whole
   words; if it does not, ask about the new command once.
   The receipt must precede the state field; never use
   generic `state set` or auto-approve. This command is reused for all Unit/batch
   checkpoints and changes require a new receipt.
   If no runnable check exists yet (greenfield), the human may defer; the first
   checkpoint then asks before verification. See the
   [exact recording commands](../../guide/12-cli-commands.md#construction-verification-command-record-human-authorization).
   Who builds the Units is not this stage's question: with two or more Units,
   the engine asks it once at the first step into Construction, after this
   stage's approval (see
   [Construction Execution](../03-orchestrator.md#construction-execution)).

7. **Present Completion & Request Approval** -- Display completion message
   with :calendar: emoji. Approval gate: Approve (proceed to Construction) /
   Request Changes. The user can override stage inclusion/exclusion at this
   gate.

### Outputs

All artifacts written to `<record>/inception/delivery-planning/`:

| File                                  | Contents                                                    |
|---------------------------------------|-------------------------------------------------------------|
| `bolt-plan.md`                        | Ordered Bolt sequence; per-Bolt Units of Work, walking-skeleton marker, Definition of Done, confidence hypothesis, expected demo |
| `team-allocation.md`                  | Bolt-to-mob assignment; Program Board analog when team count > 1; AI-only assignment when 1.5 did not run |
| `risk-and-sequencing-rationale.md`    | WSJF / risk-first / walking-skeleton-first / value-first justification for the Bolt ordering |
| `external-dependency-map.md`          | Gated items (external APIs, data availability, approval lead times, external-team hand-offs) mapped to consuming Bolts |
| `delivery-planning-questions.md`      | Clarifying questions with `[Answer]:` tags (input artifact) |

Phase boundary verification output:

| File                                            | Contents                                    |
|-------------------------------------------------|---------------------------------------------|
| `<record>/verification/phase-check-inception.md` | Inception-to-Construction traceability check results |

### Approval Gate

Standard 2-option gate: **Approve** (proceed to Construction) / **Request
Changes**. The user can override stage inclusion/exclusion at this gate.

### Notes

- **Phase boundary stage.** This is the second of three phase boundary stages
  (after 1.7 and before 3.8). The verification check validates
  Requirements-to-Stories-to-Architecture alignment.
- **Economic vs topological sequencing.** Stage 2.7 produces the dependency
  DAG (topological order falls out as descriptive geometry). Stage 2.9
  chooses a path through that DAG weighted by human value judgment.
  The planning rationale may propose delivery groupings, but execution still
  respects the actual DAG. When the first Unit cannot deliver the required
  integrated skeleton, revisit the decomposition before Construction; moving a
  marker in `bolt-plan.md` does not change which Unit the engine runs first.
- **Bolt ≠ sprint ≠ MMF.** Per the canonical Glossary, a Bolt is the
  planned Construction delivery slice from 2.9: one or more Units with a
  Definition of Done, a confidence hypothesis, and ownership. Stages 3.7
  (Build and Test) and 3.8 (CI Pipeline) run once after all Bolts.
  Sequencing heuristics (walking skeleton, WSJF) apply to Bolt order;
  they do not redefine what a Bolt is.
- **Deliberate deviation from upstream.** The upstream reference calls this
  stage "Workflow Planning" and treats it as a pure stage selector. This
  implementation (renamed to "Delivery Planning") adds Bolt sequencing,
  team allocation, and risk rationale.
- The bolt plan defines a confidence-building sequence. Each Bolt has
  defined Units of Work, a Definition of Done, and a confidence hypothesis.
- The aidlc-architect-agent validates that the proposed Bolt sequence respects
  dependencies defined in the component catalogue (`components.md`) and the
  unit-of-work-dependency artifact.
- Team allocation draws from the Team Formation artifacts (Stage 1.5) if
  they exist; when 1.5 is SKIP (mvp, classic, workshop), every Bolt is planned
  for aidlc-developer-agent (AI). The allocation is a plan, not the decision.

---

## Phase Summary

### Key Outputs

The Inception phase produces the following key outputs that carry forward into
Construction and Operation:

1. **Reverse Engineering Artifacts** (2.1) -- 9 artifacts per repository at
   `aidlc/spaces/<active-space>/codekb/<repo>/`, documenting the existing
   codebase: business overview, architecture, code structure, API documentation,
   component inventory, technology stack, dependencies, code quality
   assessment, and timestamp. (Brownfield projects only.)
2. **Requirements Document** (2.3) -- Formal requirements: functional,
   non-functional, constraints, assumptions, out-of-scope, open questions.
3. **User Stories and Personas** (2.4) -- User stories with acceptance
   criteria, priorities, and dependencies; user persona definitions. (When
   applicable.)
4. **Refined Mockups** (2.5) -- Mid-to-high fidelity mockups, interaction
   specifications, design system mapping, accessibility checklist. (When
   applicable.)
5. **Domain Design** (2.6) -- The consolidated `components.md` catalogue
   (each component's behaviour, responsibilities, dependencies, external
   dependencies, and owned entities) plus the `decisions.md` ADR log.
   (When applicable.)
6. **Units of Work** (2.7) -- Unit definitions with boundaries and complexity
   estimates, unit dependency matrix with build order, story-to-unit mapping.
   (When applicable.) `unit-of-work-dependency.md` is the artifact the
   Construction engine reads for Unit grouping and runtime batch order.
7. **Contract Summary** (2.8) -- The pinned inter-unit and public/external API
   contracts (`contract-summary.md`). (When there is a contract to pin.)
8. **Delivery Plan** (2.9) -- Bolt plan, build order, dependency matrix, team
   allocation. Approved planning content (economic sequence, multi-Unit
   grouping, DoD, confidence hypothesis, ownership) — not the runtime walk
   source.
9. **Phase Boundary Verification** (2.9) -- Inception-to-Construction
   traceability check written to
   `<record>/verification/phase-check-inception.md`.

### Handoff to Construction

Upon approval at Stage 2.9, the framework transitions to the Construction
phase. `bolt-plan.md` stays the approved planning artifact — economic
sequence, multi-Unit Bolt grouping, Definition of Done, confidence
hypothesis, and ownership. The engine does **not** consume it for Unit
grouping or walk order. Runtime batches are computed from
`unit-of-work-dependency.md` (2.7).

For new source-producing solo Unit workflows, the default is **unit-major,
serial execution with verified checkpoints**. Each Unit finishes its applicable
per-unit stages before the next. With skeleton-on, the first DAG Unit must
produce a working integrated slice, pass the recorded, human-authorized
end-to-end verification command, and receive human skeleton approval before
later Units start, even with stage-major chosen.
The legacy first-stage gate is a stage review, not proof of that result.
The verifier records a tool-owned `CHECKPOINT_VERIFICATION_RECORDED` receipt
alongside the proof file, and approval requires that receipt; a hand-written
proof file cannot verify a Unit. On a checkout with no proof file at all (a
fresh clone, another machine), that receipt stands in for the proof of a Unit
already approved whose evidence is unchanged, so nothing runs again.

Eligible skeleton-off flows offer **Continue automatically** / **Review each
checkpoint** at Construction entry; skeleton-on offers after the real skeleton
checkpoint. Known choices are not repeated. Plan Approval, verification command
selection, and enabled summary confirmation remain human-required under either
choice; summary confirmation applies only when
`directive.ceremony.summary_confirmation === "on"`. Explicit
stage-major/swarm selection controls parallel execution independently of
completion approval.

Existing workflows without checkpoints, design-only work, no-Unit flows, and
team-owned gates retain their existing behavior. Preserve explicit iteration
choices. After all applicable Unit work, Build and Test and optional CI Pipeline
run once across the solution. See the Construction protocol for metadata routing
and completion-only bookkeeping.

See `docs/guide/04-phases-and-stages.md` for the current Construction walk.

### Cross-References

- **Orchestrator**: `harness/claude/skills/aidlc/SKILL.md` --
  Routing logic, scope-to-stage mapping, stage graph, Construction flow
  definition
- **Stage Protocol**: `core/aidlc-common/protocols/stage-protocol.md`
  -- Approval gates, question format, completion messages, and the §13 Learnings
  Ritual.
- **Ideation Phase**: `docs/reference/04-stages/ideation.md` -- Previous phase
  documentation
- **Construction Phase**: `docs/reference/04-stages/construction.md` — conditional
  checkpoint default, explicit execution choices, and preserved legacy paths;
  `bolt-plan.md` is planning, not the runtime walk source
