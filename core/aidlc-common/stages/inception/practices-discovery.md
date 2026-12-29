---
slug: practices-discovery
phase: inception
execution: CONDITIONAL
condition: Always rerun for freshness. Brownfield discovers from evidence + reverse-engineering artifacts. Greenfield prompts user via structured questions using org.md defaults.
lead_agent: aidlc-pipeline-deploy-agent
support_agents:
  - aidlc-quality-agent
  - aidlc-developer-agent
  - aidlc-devsecops-agent
mode: subagent
summary_confirmation: required
produces:
  - team-practices
  - discovered-rules
  - evidence
  - practices-discovery-timestamp
consumes:
  - artifact: code-structure
    required: false
    conditional_on: brownfield
  - artifact: technology-stack
    required: false
    conditional_on: brownfield
  - artifact: dependencies
    required: false
    conditional_on: brownfield
  - artifact: code-quality-assessment
    required: false
    conditional_on: brownfield
  - artifact: architecture
    required: false
    conditional_on: brownfield
  - artifact: business-overview
    required: false
    conditional_on: brownfield
requires_stage:
  - state-init
  - reverse-engineering
sensors:
  - required-sections
  - upstream-coverage
scopes:
  - enterprise
  - feature
  - mvp
  - infra
  - classic
  - workshop
inputs: <record>/aidlc-state.md + (brownfield) reverse-engineering evidence
outputs: "team-practices.md, discovered-rules.md, evidence.md, practices-discovery-timestamp.md, plus one contribution file per support agent. On affirmation, content is promoted to aidlc/spaces/<active-space>/memory/team.md and project.md."
---

# Practices Discovery

This stage discovers how the team works: way of working, walking-skeleton
stance, testing posture, deployment, and code style. It is a hub-and-spoke
ensemble. The pipeline-deploy lead drafts; quality, developer, and devsecops
inspect the draft independently; the human resolves the practice choices; and
the lead integrates the result.

At the affirmation gate, a deterministic tool promotes the affirmed content
into the active space's `memory/team.md` and `memory/project.md`. Human approval
is not committed until that promotion succeeds.

## Steps

### Step 1: Check Conditions

Read `<record>/aidlc-state.md` to determine project type and active space:

- **Brownfield:** use available reverse-engineering artifacts and workspace
  configuration as evidence.
- **Greenfield:** use
  `aidlc/spaces/<active-space>/memory/org.md` as the default-practice source.

If `aidlc/spaces/<active-space>/memory/team.md` already contains affirmed
content, use it as re-run context for either project type. Steps 2-8 run for
both project types.

Do not skip this stage based on project type. Skip it only when the active
scope's compiled plan marks `practices-discovery` as `SKIP`.

### Step 2: Lead Draft (Always)

Delegate the first turn to `aidlc-pipeline-deploy-agent`. The lead loads its own
persona and knowledge; pass paths, not pasted persona prose.

- **Brownfield:** inspect git history, CI/deployment configuration, and the
  available reverse-engineering artifact paths. Infer branching strategy,
  deployment cadence, environment topology, and visible team conventions.
- **Greenfield:** read the five matching sections from
  `aidlc/spaces/<active-space>/memory/org.md` and treat them as suggested
  defaults, not established team facts.
- **Re-run:** read matching non-empty sections in
  `aidlc/spaces/<active-space>/memory/team.md` as the current affirmed baseline.

The lead writes an initial version of all four declared artifacts under
`<record>/inception/practices-discovery/`. The timestamp artifact remains a
draft until final integration. Only the lead edits these declared artifacts.

### Step 3: Blind Support Review

Dispatch exactly the collaborators the directive lists in `support_agents`, as
one parallel batch when the harness supports parallel delegation. Every brief
contains only the stage path, the lead draft paths, and relevant evidence
paths. No brief or context may contain a sibling's contribution: the spokes are
mutually blind.

**If `directive.support_agents` is empty, skip this step entirely** — the
collaborators switch is off for this scope, so the lead works alone
(`stage-protocol-ensemble.md` §5): the lead's draft stands as the practices,
the interview resolves them, and no spoke review runs. The full roster, when
present, is:

- **aidlc-quality-agent** - assess testing posture, coverage tooling, CI
  quality gates, test/code patterns, and gaps the interview must resolve.
- **aidlc-developer-agent** - assess naming, layer boundaries, error handling,
  file organization, and code-style conventions.
- **aidlc-devsecops-agent** - assess lint/format rules, SAST/DAST, secret and
  dependency scanning, and supply-chain controls.

Each dispatched support agent writes:

`<record>/inception/practices-discovery/contributions/<agent-slug>.md`

The first line must be `**Collaborator:** <agent-slug>`, followed by
`## Contribution` and `## Positions` as defined by
`stage-protocol-collaborators.md`. Collect every dispatched collaborator's file
before the interview. Their presence and identity markers are deterministic
completion evidence checked by the engine.

### Step 4: Interview (Always)

Create
`<record>/inception/practices-discovery/practices-discovery-questions.md` and
present structured questions for the five `memory/team.md` sections: Way of
Working, Walking Skeleton, Testing Posture, Deployment, and Code Style.

- **Brownfield:** ask only what the lead draft and independent reviews could
  not establish. Evidence can suggest an answer, but team intent remains a
  human judgment.
- **Greenfield:** ask all five areas, using the matching `memory/org.md`
  sections as suggested answers.
- **Re-run:** show the matching `memory/team.md` content as the default.

The Way of Working answer settles the branch the team's work and AI-DLC's
records merge into in the workspace's own repository (Step 5): the branch the
person keeps those records on, even when that branch is later merged into
`main`. When nothing names one, it is the branch `memory/org.md` names. For
each other repository of the work, it also settles that repository's branch
when the answer names one that is not the repository's default. Ask which only
when one answer names two branches for one repository and you cannot tell
which. When the answer also says how changes reach that branch, by pull request
(a merge request on GitLab) or by pushing to it directly, Step 5 records which.

The `memory/*.md` sections you draw the suggested answers from are written for
this framework's own resolution rules, so they carry vocabulary the person
answering has no reason to know. Two obligations follow, and they apply to the
question text as much as to the options:

- **Ask in their words, not the section's.** A section's phrasing is an input to
  your question, never the question itself. "Walking Skeleton" is the name of a
  practice; "Should we build a thin end-to-end slice first?" is a question
  someone can answer. Drop the framework's process nouns from what you present.
- **Gloss a term of art the first time it appears, in the question itself.** A
  practice with a name the user may not share gets a single clause defining it,
  in the question line rather than tucked inside one option, so the definition is
  read before the choice is made. For the Walking Skeleton area, ask it as
  **"Build a thin end-to-end slice first? A walking skeleton is a minimal
  version that runs the whole way through, built first to prove the pieces
  connect before the real features go in."** and offer the yes/no choice
  beneath it. Later mentions need no gloss.

### Step 5: Lead Integration

Delegate a final integration turn to `aidlc-pipeline-deploy-agent`. Pass the
lead draft paths, every contribution path produced in Step 3 (none when the
lead works alone), and the completed interview file. The lead alone updates the
four declared artifacts:

1. **team-practices.md** - five sections matching `memory/team.md`
   (`## Way of Working`, `## Walking Skeleton`, `## Testing Posture`,
   `## Deployment`, `## Code Style`), in team voice. `## Testing Posture`
   MUST include:
   - `- **Methodology**: tdd | bdd | atdd | test-after | custom` (one of those
     values and nothing else; put the reasons in a
     `- **Methodology evidence**: ...` bullet)
   - `- **Ordering**: <the affirmed ordering in one explicit sentence>`

   Use `custom` whenever the answer mixes cadences (for example, BDD scenarios
   before implementation with lower-level unit tests after implementation).
   Keep coverage, tooling, test-type, and scope notes as additional bullets;
   they do not replace the two structured fields.

   `## Way of Working` MUST include `- **Integration branch**: <branch>`: the
   branch Step 4 settled, as git names it and nothing else (for example `main`).
   For each other repository of the work whose branch Step 4 settled as not its
   default, it also includes `- **Integration branch (<repo>)**: <branch>`, the
   repository's name as the work lists it.
   When Step 4's answer said how changes reach that branch, it also includes
   `- **Changes reach main**: by pull request` or
   `- **Changes reach main**: by direct push`; otherwise it leaves that line
   out. On a re-run whose `memory/team.md` says either only in a sentence, write
   what that sentence means.
2. **discovered-rules.md** - `## Mandated` rules in `ALWAYS ...` form and
   `## Forbidden` rules in `NEVER ...` form, only for human-stated hard
   constraints. Each rule is one list item (`- ALWAYS ...`); a heading with no
   rule holds no list item, only `None.`
3. **evidence.md** - what each participant inspected or inferred, the
   interview decisions, and any unresolved uncertainty.
4. **practices-discovery-timestamp.md** - one line:
   `Discovered: <ISO-8601 timestamp> at commit <hash>`.

After integration, emit `PRACTICES_DISCOVERED`:

```bash
{{INVOKE}} engine state practices-event \
  --type discovered \
  --field 'Sources Scanned: <list>' \
  --field "Drafts: team-practices.md, discovered-rules.md"
```

### Step 6: Learnings + Affirmation Gate

Run the section 13 learnings ritual only when `directive.protocol_modules` lists `learnings`, then follow the affirmation gate below. When the module is absent, go directly to that gate:

1. Open the gate before the question:
   `{{INVOKE}} engine orchestrate report --stage
   practices-discovery --result awaiting-approval`.
2. Do not log the affirmation gate with `aidlc-log.ts decision` or
   `aidlc-log.ts answer`; the lifecycle `report` calls own its audit events.
3. Present `team-practices.md` and `discovered-rules.md` with two options:
   **Approve** (promote, then continue to the next stage) and
   **Request Changes**. Write the actual next stage name into the Approve
   option's description, read from the `next_stage` field of the reply that
   opened the gate, else the run-stage directive's (`Complete workflow` when it
   is null); never show the field name to the user.
4. STOP and wait for the human response.
5. Read their reply and take the matching `report` or promotion path below;
   never call `aidlc-log.ts answer` for this gate.
6. On Request Changes, report `--result rejected --user-input "Request Changes"`
   (their words are kept with the record; add `--reason` only to say more),
   revise through the lead (and re-run a support only when its evidence must be
   refreshed), then report `--result revised` before re-presenting the gate.
   A rejection invalidates any earlier promotion receipt: the engine refuses
   `approved` until Step 7's promotion re-runs after the rejection, so a later
   Approve must always re-promote the revised drafts.
7. On Approve, do not report `approved` yet. Continue to Step 7 in the same
   response turn.

### Step 7: Promote (On Approve Only)

The orchestrator does not edit active-space memory directly. Run:

```bash
{{INVOKE}} engine state practices-promote \
  --team-practices <record>/inception/practices-discovery/team-practices.md \
  --discovered-rules <record>/inception/practices-discovery/discovered-rules.md \
  --affirming-user '<user>'
```

The subcommand resolves the active space and:

- revalidates every effective support contribution and its identity marker
  before any memory write (none when the lead works alone);
- reads both drafts and
  `aidlc/spaces/<active-space>/memory/{team,project}.md`;
- replaces the five matching sections in `team.md`;
- appends stamped hard constraints under `project.md`'s `## Mandated` and
  `## Forbidden`;
- writes `project.md` first and `team.md` second;
- emits `PRACTICES_AFFIRMED` and records `Practices Affirmed Timestamp` in
  state on success, or emits `PRACTICES_OVERRIDE` on failure.

If the command exits non-zero, halt. Do not report approval or advance. The
stage remains at its open gate until promotion succeeds.

### Step 8: Commit Approval

After Step 7 prints `{"emitted":"PRACTICES_AFFIRMED",...}` and exits 0:

1. Do not emit `PRACTICES_AFFIRMED` again.
2. Commit the held approval:
   `{{INVOKE}} engine orchestrate report --stage
   practices-discovery --result approved --user-input "Approve"`.

Use the stage-protocol.md completion template:

- summarize all four artifacts, any contribution files produced (none when the
  lead works alone), and both promotion targets;
- use `<record>/inception/practices-discovery/` as the review path;
- name the next stage from the gate-opening reply's `next_stage`, else `directive.next_stage`.

## Sensors

This stage's declared outputs are markdown artifacts under
`<record>/inception/practices-discovery/`.

Imports: `required-sections`, `upstream-coverage`.

Upstream targets: `code-structure`, `technology-stack`, `dependencies`, `code-quality-assessment`, `architecture`, `business-overview`.

Brownfield upstream targets are conditional; inputs absent in a greenfield
workspace do not count as missing coverage.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
