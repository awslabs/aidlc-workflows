# Stage Definition Format

This file is the authoritative contract for the shape of every stage file
under `{{HARNESS_DIR}}/aidlc-common/stages/`. The schema (`stage-schema.ts`), the
YAML parser (`parseStageFrontmatter` in `lib.ts`), and the YAML stage
files all implement against this document.

YAML frontmatter at the top of every stage `.md` is authoritative. The
build step `{{INVOKE}} engine graph compile` regenerates
`{{HARNESS_DIR}}/tools/data/stage-graph.json` from the YAML sources; the runtime
reads the compiled JSON via the `loadStageGraph()` API. The CI drift check
`aidlc-graph compile --check` fails the build if the JSON diverges from the
YAML.

---

## File layout

```yaml
---
# YAML frontmatter — authored fields
---

# [Stage Title]

## Steps
# prose body — required, always populated

## Sensors
# compact Imports/Upstream-targets summary; stage-specific exceptions stay local

## Learn
# conditional pointer to stage-protocol-learnings.md; absent module means no diary or ritual
```

---

## Authored fields

Top-level authored fields (plus four `consumes[]` subfields).
All required unless marked optional. The schema in `stage-schema.ts`
copies this table verbatim.

| Field | Type | Required | Enum / Constraint |
|-------|------|----------|--------------------|
| `slug` | string | yes | kebab-case; must match filename stem |
| `name` | string | optional | user-facing display-name override. Omit when title-casing the slug is correct; use for acronyms, conjunctions, or established punctuation |
| `phase` | string | yes | `initialization` \| `ideation` \| `inception` \| `construction` \| `operation` (lowercase) |
| `execution` | string | yes | `ALWAYS` \| `CONDITIONAL` |
| `condition` | string | yes | free-form; describe always-on rationale for `ALWAYS`, branching condition for `CONDITIONAL` |
| `lead_agent` | string | yes | agent slug; validated dynamically against `{{HARNESS_DIR}}/agents/*.md` via `loadAgents()` — no hardcoded enum |
| `support_agents` | string[] | yes | empty list allowed; each entry a valid agent slug. For `mode: pipeline`, every entry across `lead_agent` plus `support_agents` must be unique so each ordered receipt position has one identity. Renamed from prose `Supporting Agents:` (format-only rename) |
| `mode` | string | yes | `inline` \| `subagent` \| `pipeline` \| `mob` \| `agent-team`. The stage's **communication topology**: who talks to whom while the body runs. `inline` (conductor adopts every voice, zero dispatches), `subagent` (hub-and-spoke: the conductor dispatches the lead for the draft, then each `support_agents[]` entry as a real, mutually-blind spoke, then the lead to integrate), `pipeline` (chain: the links collectively author the artifacts, each link seeing all upstream work and advancing the work product directly; after every return the conductor mints `PIPELINE_LINK_COMPLETED`, and the last link leaves the artifacts complete), and `mob` (mesh: one room, cross-talk, dissent recorded; judgment-call objections surface to the human mid-stage) are active; `pipeline`/`mob` require non-empty `support_agents`. Writing model: each dispatched support agent writes its own contribution file (`contributions/<agent-slug>.md`, stage-protocol-collaborators.md); the lead alone edits the stage's `produces[]` artifacts except that serialized pipeline links advance them directly. On `mob`/`subagent`-with-supports stages contribution files are completion evidence; on `pipeline`, the complete ordered current-attempt receipt chain is completion evidence. **`agent-team` is reserved**: the future native-bus transport for mesh collaboration (`mob` is the portable mode); no stage declares it until a consumer ships. Orchestrator code reading `mode` MUST handle `agent-team` explicitly (at minimum throw "not yet implemented"); do not fall through to a default path. The review loop is NOT a mode: `reviewer` + `reviewer_max_iterations` deliver the two-party critique topology on every mode (stage-protocol-reviewer.md §12a) |
| `reviewer` | string | optional | agent slug; invoked after artifact production and before the approval gate |
| `review_artifact` | string | optional | Required whenever `reviewer` is present. Names one required Markdown entry from `produces[]`: the artifact the review is about. The review record is keyed to it, the gate names it as the `**Review:**` path, and `--reject-finding` / `--reopen-finding` / `--fix-finding` / `--accept-finding <artifact>#R-NN` address its findings; the reviewer never writes to it (a legacy `## Review` section inside it is read for migration only). For per-unit stages it must remain applicable for every Unit kind on which any required output is applicable. Plugin contributions may add outputs but cannot change this scalar owner implicitly. |
| `reviewer_max_iterations` | integer | optional | positive integer; requires `reviewer`; defaults to `2` |
| `review_class` | string | optional | `adversarial` \| `advisory`; requires `reviewer`; defaults to `adversarial`. `advisory` is one normal-flow pass whose findings the human gate shows from the engine-owned findings list; a terminal receipt invalidated by a later output write gets one bounded recovery request at the next ordinal. `none` is not a stage value; scope `review_cap` and per-run `--review` may only lower the effective class |
| `summary_confirmation` | string | optional | `required` \| `if-present`. Marks stages using the consolidated answer review before artifact generation when `directive.ceremony.summary_confirmation` is `on`; `off` skips this checkpoint and receipt, not other required human decisions. `required` requires a questions file, exact `Looks correct` answer, human-backed receipt, unchanged questions-file digest, and native artifact writes after that receipt. `if-present` applies the same checks only when a conditional question flow created a questions file |
| `for_each` | string | optional | artifact slug; stage runs once per instance of that artifact. Omit for once-per-workflow stages. Doctor validates the artifact is produced by an upstream stage |
| `workspace_requires` | boolean | optional | Default `false`. `true` marks a stage that must write source code to the workspace root, not just planning docs under the per-intent record dir. The stage-completion artifact guard (`aidlc-state.ts` approve/advance/finalize/complete-workflow) then requires a file outside the `aidlc/` workspace tree and the harness dir, in the workspace or in one of the intent's recorded repos, before the stage can complete: a stage that wrote only its `produces[]` markdown but no code is refused. The flag also binds terminal reviews to the workspace source state (#629). On per-unit stages each terminal receipt additionally requires an engine-validated `source-manifest.json`, binds that unit's claimed paths, and completion compares the fresh claims against the stage-entry source baseline so unclaimed application-source changes fail closed (#662). The agent's writes to project files while a declaring stage is the step are never named by the line an approval says about files changed before Code Generation. Today only `code-generation` declares it |
| `produces` | string[] | yes | empty allowed; lowercase-kebab artifact names |
| `consumes` | object[] | yes | empty allowed; each entry `{artifact, required, conditional_on?, cited?}` |
| `consumes[].artifact` | string | yes per entry | lowercase-kebab |
| `consumes[].required` | boolean | yes per entry | Scoped to the active plan. `true` means "if the producing stage runs, this consume must be satisfied" — not a global assertion that the artifact always exists. Scopes that skip the producer (e.g., `bugfix` skipping `units-generation`) make the consume moot; the stage body handles graceful degradation. A `when: {producer-in-plan: <artifact>}` on the stage tells the person when the plan builds no producer for that input |
| `consumes[].conditional_on` | string | optional | `brownfield` \| `greenfield`. Omit for unconditional consumes — no `always` value |
| `consumes[].cited` | boolean | optional | `true`: the deliverables cite this input whenever it exists, and the `upstream-coverage` check reads it beside the required consumes. The compile lists these consumes as the stage's `cites`, outside the compiled `consumes`, so marking one changes no finished stage's record |
| `requires_stage` | string[] | yes | empty allowed; each entry a known stage slug. Two roles: (1) semantic data dependency; (2) presentation-order edge for stages with no semantic link but a fixed display order. Primary input to computed `display_order` |
| `scopes` | string[] | optional | each entry a scope name with a matching `{{HARNESS_DIR}}/scopes/aidlc-<name>.md` file. Naming a scope marks this stage EXECUTE under that scope; absence marks it SKIP. The per-stage transpose of the scope membership matrix — `aidlc-graph compile` reads every stage's `scopes:` and emits the compiled EXECUTE/SKIP grid (`tools/data/scope-grid.json`). The 3 initialization stages name all scopes (always EXECUTE). Absent and `[]` are treated identically |
| `when` | object | optional | `{producer-in-plan: <artifact>}`: an input this stage takes from another stage. Never removes the stage from a plan; when no stage on the plan produces the artifact (`produces` or `optional_produces`), the person is told at workflow start that this stage will run without it |
| `ars` | object | optional | Composer screening prior for a stage the shipped `tools/data/ars-priors.json` does not name (plugin stages): `targets` (list of ARS component symbols `iae` \| `csu` \| `ve` \| `r` \| `ua`; empty allowed), `cost` (integer `1`..`5`, or `null` for a stage that is never numerically screened), optional `role` (`initialization` \| `core` \| `phase-gate` \| `structural`) and optional `project_types` (non-empty subset of `brownfield` \| `greenfield`, mirroring a `condition:` that restricts the stage to one kind of project) — the same four facts as one priors-file entry. Compiled into the stage node verbatim; `aidlc-graph ars` reads it when the priors file has no entry for the slug (the file wins when both exist). A stage with neither lands as a `no-prior` row — not screenable |
| `runner` | boolean | optional | Default `true`. `false` generates no stage-runner skill for the stage (`{{INVOKE}} engine gen runners` skips it, prunes one it generated earlier, and `--check` reads it as having no runner). For a stage that only makes sense inside its scope's workflow; `/aidlc --stage <slug> --single` still runs it |
| `inputs` | string | yes | human prose (preserves today's `**Inputs**:` line) |
| `outputs` | string | yes | human prose (preserves today's `**Outputs**:` line). **Non-load-bearing at runtime** — the engine NEVER reads `outputs:` for path resolution; it resolves the node's `produces[]` artifact NAMES against the **active intent's record dir** at emit time (see "Artifact paths are engine-resolved" below). Author `outputs:` as relative artifact NAMES (or `<phase>/<stage>/<name>.md` shapes); do NOT hardcode a workspace root (`aidlc-docs/…` or `aidlc/spaces/…`) — it would read FALSE the moment the record re-roots per intent |

---

## Computed fields

Numeric display order is derived by the compile step, not authored in YAML.

| Field | Derivation |
|-------|------------|
| `display_order` | `<phase-prefix>.<sequence>`. Phase prefix: `initialization=0`, `ideation=1`, `inception=2`, `construction=3`, `operation=4`. Sequence: topological sort of `requires_stage` edges filtered to this phase, slug-alphabetical tiebreak for parallel stages |

`name` defaults to title-casing the slug. Author an explicit `name:` only when
that default would lose an acronym, conjunction, or established display label.

---

## Worked example

The `scope-definition` stage's YAML frontmatter. Use this as a
copy-paste template when authoring a new stage; the schema in
`stage-schema.ts` validates against the same shape.

```yaml
---
slug: scope-definition
phase: ideation
execution: ALWAYS
condition: Always executes — defines the scope boundary and prioritized backlog
lead_agent: aidlc-product-agent
support_agents:
  - aidlc-delivery-agent
mode: inline
summary_confirmation: required
produces:
  - scope-document
  - intent-backlog
  - scope-definition-questions
consumes:
  - artifact: intent-statement
    required: true
  - artifact: feasibility-assessment
    required: false
  - artifact: constraint-register
    required: false
requires_stage:
  - intent-capture
scopes:
  - enterprise
  - feature
  - mvp
inputs: Intent statement, feasibility assessment, constraint register
outputs: scope-document.md, intent-backlog.md, scope-definition-questions.md (under this stage's record dir, engine-resolved)
---
```

Note: no `display_order` (computed), no `for_each` (stage runs once per
workflow — field omitted). The `outputs:` line names the artifacts as relative
NAMES, not rooted paths — the engine resolves the root (see below).

---

## Artifact paths are engine-resolved (no stage `.md` hardcodes a root)

A stage emits relative artifact **names** (its `produces[]`); the engine
resolves them to canonical write paths at directive-emit time, **against the
active intent's record dir** — `aidlc/spaces/<space>/intents/<YYMMDD>-<label>/<phase>/<stage>/<name>.md`
(a pre-workspace project is migrated to this layout on first touch — there is no
flat-root resolution path post-migration). The resolver is `resolveArtifactPath` / `memoryPathFor` in
`aidlc-orchestrate.ts`, threaded with the active intent's relative record dir
(`relativeRecordDir` in `aidlc-record-core.ts`). **No stage `.md` hardcodes a workspace
root** — the `outputs:` frontmatter and any "Create `…/…`" prose are
human-facing documentation only; the engine hands the conductor the resolved
`produces[]` path. Treat a rooted path literal in a stage file as a doc bug, not
a behavior contract.

The same emit-time resolution splits the consumed inputs by presence: the
directive's `consumes` lists only resolved paths that exist on disk, and any
REQUIRED declared input whose file is absent moves to `consumes_absent`,
annotated `expected: true` when the producing stage is off this work's plan
(the scope's grid with the stage changes the state records, from `--skip` /
`--add` at creation or from recompose) or every on-path producer is recorded
`[S]` after a conditional runtime skip (the producer did not run — see
`consumes[].required` above).
`expected: false` means an on-path producer was not skipped but the file is
still missing. A `required: false` consume that is absent is simply dropped —
an optional input that does not exist is not an input, never a gap. The
conductor is never pointed at a path that cannot be read; absence-by-design
arrives as data, not as a failed read. For a stage that runs once in work with
Units, an input a per-Unit stage writes follows its own rule, required or not:
where the plan's Units can be read, it stays in `consumes`, once, with
`{unit-name}` in its path, while any Unit has the file (`units_note` says which),
and leaves the step when no Unit has it.

---

## Body compartments

Three compartments, declared in this order. Only `## Steps` is populated
today; `## Sensors` and `## Learn` are reserved heading slots that
future releases will populate.

| Compartment | Today | Future | Parser rule |
|-------------|-------|--------|-------------|
| `## Steps` | Required, populated | Unchanged | Always present |
| `## Sensors` | Reserved, absent | Populated (deterministic sensors) | Parser tolerates absence |
| `## Learn` | Reserved, absent | Populated (loop drivers, observer rules) | Parser tolerates absence |

**Body structure rule:** all existing body content lives under
`## Steps` and nothing else. The parser tolerates absence of the
`## Sensors` and `## Learn` headings.

---

## Compile + drift invariant

`aidlc-graph compile` reads all stage YAML sources and regenerates
`{{HARNESS_DIR}}/tools/data/stage-graph.json`. Consumers continue to read the compiled
JSON via `loadStageGraph()`.

`aidlc-graph compile --check` re-runs the compile in memory, diffs against
the checked-in JSON, and exits non-zero if different. CI runs this on every
change. Drift is impossible if the check passes.

`aidlc-graph` implements this contract. See
`aidlc-graph.ts` in the harness tools directory for the library and CLI
(8 exports: loadGraph, producersOf, consumersOf, topoSort, findCycles,
subgraphForScope, validateScope, artifactsRegistry; plus compile, compile
--check, and seven query subcommands).

---

## Future extensions — reserved namespace

Fields not active today but reserved by intent. No stage declares
them; the schema rejects unknown keys. Naming them here prevents
future contributor additions from colliding with planned primitives.

| Key | Purpose |
|-----|---------|
| `on_failure` | Declarative error recovery (jump-back, retry-with-adjusted-inputs). Moves revision semantics out of `stage-protocol-recovery.md` prose |
| `blocks_on` | Completion dependency without data read. Splits today's overloaded `requires_stage` (which conflates "I consume your output" with "I run after you") |
| `timeout`, `retry` | Execution budgets. Homed in sensor bindings and loop config, not stage frontmatter (mirrors Claude Code's task-API design — no primitive-level retry/timeout) |

Precedent for the reserved-namespace pattern: the audit taxonomy declares
event names centrally before their owning tool or hook consumes them; `ERROR_LOGGED` and
`RECOVERY_COMPLETED` are current owned examples.

**Consumer contract for `mode`:** orchestrator code reading the `mode` field
must handle `agent-team` explicitly. At minimum, throw "mode agent-team not
yet implemented". Do not fall through to a default execution path — silent
fallthrough on enum extension is a known foot-gun flagged by review.

**Swarm-trigger coupling:** the autonomous Construction swarm fires on a
field match (`for_each: unit-of-work` + `mode: subagent`). Re-moding the
per-unit build stage to any other topology silently takes it off the swarm
path (units build serially). `aidlc-graph compile` emits an advisory on
stderr when it sees that shape.

---

## Cross-references

- `stage-protocol.md` — runtime execution behaviour (approval gates, question
  flow, state tracking). This spec covers file format; stage-protocol covers
  behaviour.
- `SKILL.md` — orchestrator routing and dispatch.
