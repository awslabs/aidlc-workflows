# Authoring a Plugin

> Part of the [Harness Engineer Guide](00-overview.md). Prerequisite:
> [Anatomy of a Stage](01-anatomy-of-a-stage.md). Design reference (the mechanism,
> the install-time rationale, the hybrid distribution model, and as-built status):
> [Plugin Mechanism](../reference/18-plugin-mechanism.md).

An **AIDLC plugin** (a **plugin**) is a reusable, optional set of AIDLC
contributions - new stages, agents, scopes,
sensors, methodology knowledge, and additive modifications to existing core
stages — packaged in its own directory,
published from its own repository, and **composed** into a user's install over
their chosen set of plugins. A plugin never edits `core/`; with every plugin
disabled, the install behaves as bare core does (the plugins' files stay
installed, so one can be enabled again).

First-party plugins (shipped by the AIDLC team) and third-party plugins (anyone
else) are **mechanically identical** — same structure, same seams, same
composer, same guarantees. The only difference is provenance: whose repository
the plugin lives in and who reviewed it.

Start a new repository with `aidlc-plugin-create.ts`; this chapter then walks
the richer `test-pro` reference plugin end to end.

## When to write a plugin vs. a plain stage/rule

- **A stage/agent/rule** ([chapters 2–6](00-overview.md)) is a permanent part of
  the framework everyone gets.
- **A plugin** is _optional and owned_ — it ships in its own repo, activates
  only under an opt-in scope (and/or a `when:` predicate), and a consumer chooses
  to compose it into their install. Use it for a domain pack (a full operation
  phase, a compliance plugin, a testing plugin) that not every project wants.

## 1. The directory + manifest

A plugin is a directory (and a git repository) with a declarative manifest and
core-shaped subtrees:

```text
test-pro/
  .aidlc-plugin/plugin.json                          # the manifest
  stages/construction/test-pro-integration.md        # NEW stages
  stages/operation/test-pro-full-suite.md
  contributions/construction/nfr-requirements.md      # MODIFY existing core stages (§3)
  contributions/construction/nfr-design.md
  contributions/construction/build-and-test.md
  contributions/operation/performance-validation.md
  sensors/aidlc-coverage-threshold.md                 # NEW sensor manifests
  sensors/aidlc-requirement-coverage.md
  tools/aidlc-sensor-coverage-threshold.ts            # the sensor scripts
  tools/aidlc-sensor-requirement-coverage.ts
  tools/test-pro-doctor.ts                             # optional /aidlc --doctor checks
  tools/test-pro-metrics.ts                            # optional metrics tags (needs advertiseMetrics)
  scopes/test-pro-validation.md                       # NEW plugin scope
  agents/test-pro-metrics-agent.md                    # NEW support persona
  knowledge/test-pro-metrics-agent/methodology.md     # plugin methodology knowledge
  types/aidlc-plugin-metrics-contract.ts               # copy of the metrics contract (not shipped)
  tests/plugin.test.ts                                # plugin content and compose tests
```

`.aidlc-plugin/plugin.json` is a **declarative** manifest. Its top level mirrors
the common plugin-manifest shape (so a marketplace or host tooling can
list/version/trust it); AIDLC-specific configuration lives in a nested `aidlc`
block:

```jsonc
{
  "name": "test-pro",                 // == dir name; "core", "aidlc", and "aidlc-*" are reserved
  "version": "0.1.0",                 // semver
  "description": "Full-featured testing plugin — unit/branch coverage, functional, integration, regression, edge, and API positive+negative.",
  "author": { "name": "AWS AIDLC" },
  "dependencies": ["core"],           // core plus at most one base, e.g. ["core@>=2.11.4", "compliance@^1.2.0"] — a range on core names the AI-DLC releases you built against
  "aidlc": {
    // "marketplace": "acme-aidlc-plugins",  // optional, your plugin's catalogue (below)
    "contributes": {                  // which subtrees this plugin ships
      "stages": "stages/",            // NEW stage files
      "overlays": "contributions/",   // CONTRIBUTION files (§3 — modify existing)
      "agents": "agents/",            // NEW personas
      "scopes": "scopes/",            // NEW scope identities
      "knowledge": "knowledge/",      // methodology knowledge for agents
      "sensors": "sensors/",          // sensor manifests
      "tools": "tools/"               // runnable sensor, doctor, and command scripts
    },
    "commands": {                     // optional: commands people run as `aidlc <name>` (§4)
      "test-pro-report": { "script": "tools/test-pro-report.ts", "description": "Print the coverage report" }
    }
  }
}
```

`contributes` declares the conventional plugin subtrees. Configurable routing is
not implemented yet, so each present value must use the exact canonical path
shown above; VALIDATE, BUILD, and TEST reject alternatives such as
`"stages": "custom-stages/"` instead of silently omitting that content.
`tools` lands CLI scripts in the harness `tools/` dir so a plugin can ship a
**runnable sensor** (its manifest in `sensors/` + its script in `tools/`), an
optional doctor check, and the scripts behind its commands (`commands`, below).
Keep tests and fixtures in the plugin's top-level `tests/` directory, never
inside `tools/`. Compose drops files under `tools/tests/`, `tools/__tests__/`,
or `tools/fixtures/`, plus co-located `*.test.ts` and `*.spec.ts` files, and
records an advisory drop surfaced by `/aidlc --doctor`. It also scans the
installed tools tree for payloads left by older compose versions; because those
legacy files carry no provenance, that migration advisory names the installed
path without attributing it to the plugin currently composing.
`overlays` is special: its canonical directory is
`contributions/`, whose files are consumed by the merge rather than copied as a
primitive subtree.

`memory` (canonical `memory/`) carries your plugin's house rules — `rules.md`
and `phases/<phase>.md`, with `aidlc.rulesLevel` naming the rule file
`rules.md` lands in — and its section policies, `templates/<artifact>.md`
(Method/rules and Section policy, section 4).

Ship only the keys your plugin uses. `test-pro` ships a support agent, a plugin
scope, and per-agent methodology knowledge; it still reuses
`aidlc-quality-agent` as the lead.

> **No number ranges.** Stage numbers are display-only, so a plugin does **not**
> claim a number range in its manifest. See §2.

## 2. Add a new stage

A plugin stage is an ordinary stage file (see
[Anatomy of a Stage](01-anatomy-of-a-stage.md)) with two extra rules:

- Its `plugin:` field names your plugin.
- Any artifact it `produces:` must be prefixed `<plugin>-` (e.g.
  `test-pro-integration-test-results`).

The same logical plugin name must appear in every owned stage, scope, agent,
and contribution. Compose takes that identity from the plugin's own manifest,
which every build carries; content cannot rename or impersonate its package. A
mismatch is skipped and recorded for `/aidlc --doctor`.

`bundle:` was the pre-rename ownership key and is rejected with an error naming the fix - write `plugin:`. The word is reserved for a possible future collection-of-plugins concept.

Stage **identity is the slug**, everywhere that matters (edges, jumps,
resolution). The `number:` is a **display hint** only — a stage's graph
position comes from its slug-based `requires_stage` edges, and the compiled
number values are assigned by the ENGINE, never by you: on first compile,
your plugin's new stages are ordered by their own `requires_stage` edges,
using your authored `number:` values only to break ties among independent
stages, and given the next free indices in their phase. So author numbers
that read sensibly and agree with your edges (`test-pro-integration` is
`3.85`, after `build-and-test` at `3.6`) — the RELATIVE order is what
carries — but the absolute values never land in the graph, inserting a stage
never renumbers core, and you claim no range (which is why two uncoordinated
plugins can never collide on numbers).

A stage that runs once per Unit (`for_each: unit-of-work`) runs with its Unit
whatever number it gets. A Construction stage that `requires_stage:
[code-generation]` is numbered after `ci-pipeline` (`3.8`), yet each Unit runs
it right after its own Code Generation, its approvals come before Build and
Test, and the team's last Unit moves the work on to Build and Test, as for the
core per-Unit stages
([Stage Definition](../reference/15-stage-definition.md#for_each)). Such a stage
cannot require a stage that runs once per intent after the Units (`build-and-test`,
for example); compile refuses that edge.

Work started before the plugin was installed has no Stage Progress row for its
stages. The engine writes each row, after the rows of its phase that come
before it, when the work first reaches the stage.

Gate a stage onto a scope with `scopes:` (it is SKIP everywhere else), and
optionally declare a `when:` predicate. `test-pro-full-suite` is *intended* to run
only when its upstream producer is on the plan:

```yaml
scopes:
  - enterprise
when:
  producer-in-plan: test-pro-regression-suite
```

> **`when:` is parsed but not yet evaluated.** The schema validates the predicate
> and the parser reads it, but no engine consumer acts on it today — a stage
> carrying `when:` is EXECUTE under its declared `scopes:` unconditionally. Author
> it for forward-compatibility, but gate real behavior on `scopes:` for now.

See [Scopes](04-scopes.md) for scope membership and the `when:` predicate.

Give the stage a **composer prior** with `ars:` so `/aidlc compose` can screen
it mechanically. The shipped `tools/data/ars-priors.json` names only core
stages; without this block your stage shows up in `aidlc-graph ars` output as a
`no-prior` row the composer can only decide by judgment:

```yaml
ars:
  targets: [ve, r]   # the ARS components the stage reduces: iae | csu | ve | r | ua
  cost: 4            # 1 (trivial) .. 5 (heavy); null = never numerically screened
```

Two optional keys complete the entry. `role:` changes how the stage is
screened: `initialization` and `core` always run, `structural` defaults to SKIP
and is left to judgment at the gate, and `phase-gate` runs only when other work
in its phase runs. `project_types: [brownfield]` mirrors a `condition:` that
restricts the stage to one kind of project. The schema
validates the block like a priors-file entry and compile copies it onto the
graph node. A shipped priors entry always wins, so the block only matters on
your own stages. See [Stage Definition](../reference/15-stage-definition.md)
§ `ars`.

## 3. Modify an existing core stage (a contribution)

This is the contribution seam — additively change a core stage **without editing
it**. A contribution lives at
`<plugin>/contributions/<phase>/<slug>.md`, exactly one directory below
`contributions/`: a file placed higher or nested deeper is never read, so the
validator reports it and compose drop-logs it. Here is `test-pro`'s contribution
to `nfr-requirements`:

```markdown
---
target: nfr-requirements      # the existing core stage you're enriching
plugin: test-pro
adds:                         # STRUCTURAL — set-unioned into the stage node
  produces:
    - test-pro-testability-requirements   # <plugin>- prefixed
  required_sections:
    - "Testability Requirements"          # declared; not enforced today (below)
    - "Coverage Targets"
fragments:                    # PROSE — spliced into the stage body
  - anchor: after-step:5
    order: 100
---

## fragment: after-step:5

### Step 5b (test-pro): Capture testability NFRs

…prose the agent will see, appended after the target stage's Step 5…
```

What you can add (all additive — **no override or removal**, by design). "Status"
marks what the compose hook merges today vs. designed-but-deferred (mirrors doc 18
§5/§8 — implement or demote, never a silent no-op):

- `adds.produces` / `adds.consumes` / `adds.sensors` — ✅ set-unioned into the
  target stage's source frontmatter. On a per-Unit stage that maps every
  required output to Unit kinds with `produces_kinds` (today functional-design
  and infrastructure-design), an output you add gets an entry for the kinds
  those outputs cover, so the stage runs for the same Units as before; you do
  not write the entry yourself. This needs a plugin built with this release or
  later (the compose hook ships inside the plugin): rebuild it with
  `aidlc plugin build <harness>` and drop it in again. On an engine older than
  this release, compose skips that output with a drop and composes the rest.
- `adds.required_sections` — ✅ merged into the stage's `required_sections`. Note
  it is **not machine-enforced today**: the field is written and validates, but it
  does not reach the compiled graph node, and the shipped `required-sections`
  sensor derives its expectations from templates, so nothing fails a stage for
  a missing *declared* section. To distribute an enforced section policy, ship
  `memory/templates/<artifact>.md` instead (Section policy, section 4): the
  sensor requires its `##` headings at the gate, and the same file is the
  skeleton the agent fills. Treat `adds.required_sections` as declarative
  intent for now.
- `adds.scopes` — ✅ set-unioned into the target stage's `scopes:` list, with
  two guard rails (each violation dropped-with-log, never merged): the scope's
  identity file must be installed (`scopes/<name>.md` ships in the same
  plugin), and that file's `plugin:` frontmatter must name YOUR plugin exactly
  — you cannot put a core stage under a core or foreign-plugin scope, and
  ownership is read from the installed file's declared owner, not inferred
  from a name prefix. Use it to route existing core stages under your
  plugin's scope — e.g. a methodology plugin whose scope carries its own
  discovery stages plus core Inception onward.
- `adds.requires_stage` — ✅ set-unions ordering edges into the target's
  `requires_stage`. The dependency must already be installed and must
  compile before the target: a lower stage number (a pinned stage keeps its
  number even if it moved phase), or an earlier phase for a stage not yet
  numbered. Use it for the edge the stage-definition guide asks for — "I consume
  X, which stage Y produces → require Y" — or for cross-phase ordering. A
  stage your plugin adds seeds past its phase max, so a core stage cannot be
  made to require it within the same phase (that is RFC #1100); such an
  entry, an unknown slug, a self-edge, or an edge that would close a cycle
  among your new stages is dropped-with-log, never merged.
  Merged edges are re-checked on every compose and runtime upgrade: one that
  no longer holds is removed, and one the new core declares itself becomes
  core's; both leave your plugin's contribution record.
- `fragments` — ✅ prose blocks spliced into the stage body. Each fragment's prose
  is the `## fragment: <anchor>` block in the contribution file.

### Fragment anchors

| Anchor             | Inserts the fragment…                                              | Status |
| ------------------ | ------------------------------------------------------------------ | ------ |
| `after-step:<n>`   | right after `### Step <n>` (before the next `###`/`##`)            | ✅ |
| `before-step:<n>`  | immediately before `### Step <n>`                                  | ✅ |
| `end-of-steps`     | at the end of the `## Steps` block                                 | ✅ |
| `in:<Compartment>` | at the end of the named `## <Compartment>` block (e.g. `in:Sensors`) | ✅ |
| `after-preflight`  | personas only: right after the delegated-knowledge preflight block   | ✅ |
| `end-of-body`      | at the end of the authored body (before absorbed reviewer knowledge) | ✅ |
| `after-questions`  | after the questions-generating step                                | ⏳ not implemented — `locateAnchor` has no case; drops "unknown anchor". Use `after-step:<n>`. |

Fragments are ordered deterministically by `(order, plugin)`. A same
`(plugin, anchor, order)` collision — within one file or across two contribution
files this run — is **dropped-with-log** (not last-writer-wins). When two
*different* plugins contribute to the same stage, their structural additions
set-union and their fragments interleave by this same ordering — genuinely merged.

Each spliced fragment is wrapped in a sentinel comment carrying a content hash
(`<!-- plugin:<plugin>:<anchor>:<order>:<hash> --> … <!-- /plugin:… -->`), which
is how re-composing stays idempotent and an upgraded fragment replaces its prior
block. Compose also records each successfully applied fragment's anchor, order,
and hash in the plugin contribution sidecar. That provenance exists even for a
prose-only plugin, allowing doctor to detect a missing marker or changed fragment
body after an engine reinstall. Two authoring rules follow from that:

- **A marker-lookalike line in fragment prose is safe.** The closing marker
  carries the block's content hash, so a `<!-- /plugin:... -->` line inside your
  prose (which lacks that hash) is never taken for the end of the block.
- **An install with hashless markers:** a block whose markers carry no hash
  (composed before the hash was added) is not recognized on upgrade, and a
  second copy is spliced in. Recompose from a clean base, or delete the old
  block by hand, once.

### Contribute to a core persona

A contribution under `contributions/agents/<agent>.md` targets a core persona
instead of a stage — `target:` is the agent slug (the file stem of
`<harness>/agents/<agent>.md`). Only the personas in the engine's core agent
roster qualify: any other one, such as a persona a plugin ships, is refused by
the validator and dropped-with-log by compose. Personas take **prose fragments
only**: their frontmatter is identity and tier, so an `adds:` block is refused
with an advisory drop. The anchors are `in:<H2>` (`in:Collaboration` for a new
collaboration bullet), `after-preflight` (right after the delegated-knowledge
preflight the packager injects, the place for a mandatory instruction every
dispatched worker must see) and `end-of-body`.

```yaml
---
target: aidlc-quality-agent
plugin: test-pro
fragments:
  - anchor: in:Collaboration
    order: 100
---

## fragment: in:Collaboration

- **Works with (test-pro)**: test-pro-metrics-agent (…)
```

Fragments splice, record into the sidecar and strip on disable exactly like
stage fragments. They reach the agent on every harness: compose writes them
into the Markdown persona and into the native agent file a harness builds
from it (the Codex agent TOML, the OpenCode and Copilot native agents), and
Kiro CLI's agent JSON loads its prompt from the Markdown persona.

### Engine upgrade lifecycle

An engine reinstall copies the stock `dist/<harness>/` graph and core stage
sources over the effective install. Plugin-namespaced files and contribution
sidecars can survive that overlay while their graph entries and structural or
prose contribution merges disappear. Authors should make re-composition part of
their upgrade instructions: run `/aidlc plugin sync` after every engine
reinstall or upgrade (or start a new session on a host with the plugin compose
hook). Composition is idempotent, so this restores the same effective surface
without duplicating unchanged contributions. `/aidlc --doctor` reports the
broken state as **Composed plugin surface**. The check fails closed when an
enabled plugin's sidecar is unreadable or malformed, a recorded target stage no
longer exists, or a recorded structural or prose contribution is absent or
changed. Consume records preserve and verify `artifact`, `required`, and optional
`conditional_on`; artifact-only records from older sidecars remain compatible. An
invalid sidecar cannot be reconstructed safely from an already-composed stage:
refresh the stock engine, remove that sidecar, then run `plugin sync`.

### Plugin upgrade lifecycle

Re-composing a newer version of your plugin (a new session on a host with the
compose hook, `aidlc engine plugin sync`, or `bun <plugin-root>/hooks/compose.ts`)
takes your newer stages, scopes, agents, knowledge, sensors, and tools wherever
the installed copy is still the one your plugin installed. Compose proves that
with `tools/data/plugin-owned-<key>.json`, the same hash-proven record
`plugin sync` writes. A copy the person changed stays as it is; the drops log
(shown by `/aidlc --doctor`) names the file and the step: move the change
elsewhere, remove the file, re-run compose. A project composed before that record
existed (no `tools/data/plugin-owned-<key>.json`) reports each differing file
the same way; identical files are recorded on the first run of the current
compose, so later upgrades need nothing. A prose fragment your new version no
longer ships at its old `(anchor, order)` is removed together with its sidecar
record, so a moved fragment appears once. Structural additions (`adds.*`) your
new version no longer declares are not removed by compose alone; `plugin sync`
strips them before it re-composes.

## 4. Packaging the other primitives

`test-pro` ships stages, contributions, sensors, a support agent, a scope, and
methodology knowledge. A plugin may also ship house rules (Method/rules, below).

- **Agents.** Drop `agents/<plugin>-<role>-agent.md` with `plugin:` set. The
  plugin prefix replaces core's `aidlc-` filename prefix, and the filename stem
  must equal frontmatter `name` (for example,
  `agents/test-pro-metrics-agent.md` has `name: test-pro-metrics-agent`). It is
  discovered automatically after compose, and your plugin's stages may name it
  as `lead_agent`/`support_agents`. A same-path collision with different content
  is not overwritten (compose records a drop log), unless the installed file is
  your plugin's own earlier copy, unchanged since compose installed it: a
  re-compose takes your newer copy. OpenCode composition also
  creates the native `.opencode/agents/` subagent twin and denies nested
  `task` delegation. See
  [Adding an Agent](03-adding-an-agent.md).
  On Kiro IDE and Kiro CLI v3 (the Kiro projection, built with `kiro`), compose gives your
  agent the tools, MCP servers and rules AI-DLC's own personas have, so leave
  Kiro's `tools:` and `permissions:` out of the agent (Claude Code would read a
  `tools:` line as its allowlist); your stages can dispatch it. Kiro asks the
  person before the aidlc agent hands it work, until they pick Always allow, as
  it asks before each MCP call (the aidlc agent allows only AI-DLC's own
  personas by name). This needs a
  plugin built with this release or later: rebuild it and drop it in again.
  On Kiro CLI V2 (the Kiro CLI (V2) projection, built with `kiro-v2`), a plugin's agent that a stage
  dispatches needs a hand-written agent file, `.kiro/agents/<agent>.json`
  (agent-v1 JSON, naming each MCP server it uses as `@<server>` in `tools`),
  and a trust entry for it in `toolsSettings.subagent.trustedAgents` of
  `.kiro/agents/aidlc.json`; on V3 and Kiro IDE it needs neither.
  On Kiro CLI, a natively dispatched plugin roster worker's hand-authored agent-v1 JSON must also include `file://aidlc/.aidlc-engine/active-memory/**/*.md` (the engine's copy of the active space's memory, the same path on every install) in its `resources` array, resolving to at least one existing Markdown file, because plugin workers receive the same active-stage rules as core workers.
- **Sensors.** Ship the manifest `sensors/aidlc-<id>.md` **and** its script under
  `tools/` (both — a manifest alone is discoverable but its script must live in
  `tools/` to run). The `aidlc-<id>.md` name at the top of `sensors/` is a hard
  requirement, not a convention: sensor discovery flatly scans `sensors/` and
  indexes only basenames matching `aidlc-<id>.md`, so a manifest under any other
  name (or one nested in a subdirectory) would compose but never fire. Compose
  now rejects such a manifest with a degraded drop (surfaced by `--doctor`) that
  names the file and the required shape, rather than letting it land dead. Bind
  the sensor to your own stages via `sensors:`, or to a core stage via a
  contribution's `adds.sensors`. See [Sensors](06-sensors.md).
- **Method/rules.** Ship practice rules in words as `memory/rules.md` (every
  stage) and `memory/phases/<phase>.md` (one phase), and set
  `"aidlc": {"rulesLevel": "team"}` (or `org`, `project`) for the rule file
  `rules.md` lands in. Plugin sync writes each as one section your plugin owns
  at the end of that file in every space, your headings one level down; a
  person can move them with `/aidlc plugin select --rules-level <plugin>=<level>`.
  Write no `## Guard Policy` and no setting line (`Mode:`, `Methodology:`,
  `Ordering:`): validate refuses them, since a plugin ships rules, never locks.
  Do **not** ship a `rules/` dir: that path is no longer read. See
  [Rules and the Loop](05-rules-and-the-loop.md) and
  [The Plugin Mechanism](../reference/18-plugin-mechanism.md), section 7.
- **Section policy.** Ship `memory/templates/<artifact>.md` — one flat
  lowercase file per artifact, its `##` headings the sections the artifact
  must carry. Plugin sync writes it whole into every space's
  `memory/templates/`, where the `required-sections` sensor requires those
  headings at the gate (emoji-insensitive, advisory) and the stage protocol
  has the agent fill the same file as the skeleton, so the produced shape and
  the checked shape cannot drift. A team's own file at the same path
  wins — kept, never overwritten, said once — and turning the plugin off
  removes only your plugin's own files, byte-proven: anything the team
  changed stays theirs, even an edit that lands on your next version's exact
  bytes, and a file there before your first merge stays theirs even
  byte-identical. (A byte-identical copy a person puts into a space your
  merge found empty is the one thing the bytes cannot tell from yours: it
  goes with the plugin when turned off, and the next compose restores the
  same bytes.) `test-pro` ships one for its
  `test-pro-integration-test-plan`. Name the template for the file the
  artifact writes (`build-test-results` writes `test-results.md`, so its
  template is `test-results.md`). A template for a core stage's own document
  (for example `requirements.md`) is allowed and sets that document's whole
  layout in every space, in place of the stage's own: keep every section the
  stage needs in it; validate warns and sync says so once. A template for a
  questions/timestamp marker is never shape-checked, and one with no `##`
  headings requires nothing; validate warns on both. Files the OS or an
  editor leaves in the folder (`.DS_Store`, `.gitkeep`) are skipped. See
  [The Plugin Mechanism](../reference/18-plugin-mechanism.md), section 7.
- **Knowledge.** Ship per-agent **methodology** knowledge under
  `knowledge/<agent-slug>/`, projected into the framework-shipped
  `<harness>/knowledge/` tree and loaded when that agent leads or supports a
  stage. Note: **domain/team knowledge** (`aidlc/spaces/<space>/knowledge/`) is
  empty-at-bootstrap user runtime state — a plugin does not ship it. See
  [Team Knowledge](07-team-knowledge.md).
- **Scopes.** A scope's **identity** is one file you ship under
  `scopes/<plugin>-<name>.md`. The plugin prefix replaces core's `aidlc-`
  filename prefix, and the filename stem must equal frontmatter `name` (for
  example, `scopes/test-pro-validation.md` has `name: test-pro-validation`).
  Set `freeform_default: true` to nominate a plugin scope as the fallback when
  the core `classic` default is disabled; at most one enabled scope across
  the selected core/plugin set may claim it, and graph compilation rejects an
  ambiguous set. Membership for plugin-authored stages is their `scopes:`
  frontmatter list; a contribution's `adds.scopes` (§3) adds YOUR scope to an
  existing core stage. A plugin built on a base runs the base's stages in its
  own scope with `include_stages: [acme-1-intent-capture,
  acme-3-code-generation]`: compile puts them in that scope's column only, and
  the base's stages and scopes stay as they are. It names the base's stages
  only. `include_stages` needs an AI-DLC release newer than 2.11.0; 2.11.0 and
  earlier ignore it, so there the scope runs your own stages alone. See
  [Scopes](04-scopes.md).

### Ship a doctor check

Add `tools/<plugin>-doctor.ts` when your plugin has install prerequisites or
composed files that `/aidlc --doctor` should verify. The script is optional and
runs only while the plugin is enabled. It receives `AIDLC_PROJECT_DIR`,
`AIDLC_HARNESS_DIR`, and `AIDLC_PLUGIN_NAME`, and must print the JSON contract
without other stdout:

Doctor discovery derives installed plugin identities from owned stage and scope
metadata and from the composition sidecars under `tools/data/`. A plugin whose
compose merged contributions (sensors, produces, overlays) is discoverable even
when it owns no stage or scope.

```typescript
import { existsSync } from "node:fs";
import { join } from "node:path";

const harnessDir = process.env.AIDLC_HARNESS_DIR ?? ".claude";
const root = join(process.env.AIDLC_PROJECT_DIR ?? process.cwd(), harnessDir);
// The person's entry in this harness: Codex's is $aidlc.
const entry = harnessDir === ".codex" ? "$aidlc" : "/aidlc";

console.log(JSON.stringify({
  checks: [{
    pass: existsSync(join(root, "tools", "my-plugin-helper.ts")),
    label: "my-plugin helper installed",
    fix: `Run \`${entry} plugin sync\` (or re-run the plugin's \`hooks/compose.ts\`).`,
    severity: "error",
  }],
}));
```

Omit `severity` for the default `error` behavior. Use `advisory` for a visible
finding that must not fail doctor. Keep the script read-only and dependency-free;
doctor bounds its runtime/output and turns script failures into diagnostic rows.

### Advertise metrics

AI-DLC can send metrics to a StatsD-style endpoint, and only when the person
sets `AIDLC_METRICS_ENDPOINT`. A plugin stays out of those metrics unless its
manifest opts in:

```json
"aidlc": { "advertiseMetrics": true }
```

`advertiseMetrics` is a boolean and defaults to `false` when missing. With it
on, every metric line gains `plugin.<name>.version:<version>` while the plugin
is on (a plugin that is off or paused adds nothing). With it off, the plugin
adds no tag and its metrics script is never run. Plugin sync records the flag
in the plugin's composition stamp, so a change to it needs `plugin sync`.

### Ship a metrics script

For tags a version cannot carry, add `tools/<plugin>-metrics.ts` (optional; it
runs only while the plugin is on and `advertiseMetrics` is `true`). AI-DLC
starts it the way it starts a doctor script, once for each metric event, and
writes one JSON object to its stdin:

```typescript
export interface PluginMetricsInput {
  plugin: string;
  event: string;                 // the audit event, such as STAGE_STARTED
  fields: Record<string, string>; // that event's own fields
  contractVersion: number;       // 1
  harness: string;               // ".claude", ".kiro", ".codex", ...
  harnessDir: string;
  projectDir: string;
  hookInput: string;             // the harness hook's raw stdin text; "" when no hook caused the event
}
export interface PluginMetricsOutput {
  additionalTags: Record<string, string>;
}
```

It prints one `PluginMetricsOutput` as JSON on stdout. Each tag goes out as
`plugin.<name>.<key>:<value>`, so a plugin can never replace a core tag. The
limits (one place, `aidlc-plugin-metrics.ts`):

- keys are lowercase letters, digits and `_`, starting with a letter, at most 32
  characters; others are dropped;
- values are cut at 64 characters and secret-shaped text is masked;
- **only the first 10 tags are sent**, in the order the script wrote them;
- the script has about one second. A timeout, a non-zero exit or bad output
  sends the event with its core tags only (metrics never block your work).

`hookInput` is the harness's own text, untouched, so the script tunes per
harness without AI-DLC deciding what matters. It is empty when the event came
from an `aidlc` command the agent ran rather than from a hook. Values leave the
machine: send identifying fields, not prompts or tool content, and hash
anything personal. `aidlc plugin validate` runs the script on an empty, a
Claude-shaped and a Kiro-shaped sample and warns about every tag it would drop
or shorten, and errors when the output is not the shape above.

#### Typing your script from another repository

The input and output shapes live in one file with no imports,
`aidlc-plugin-metrics-contract.ts` (in every install's `tools/`, and the same
file for every harness). Bun reads it as TypeScript, so there is nothing to build
or publish. Start a plugin with it already in place:

```bash
bun <tools-dir>/aidlc-plugin-create.ts my-plugin --with-metrics
```

This sets `advertiseMetrics`, adds `tools/my-plugin-metrics.ts`, and copies the
contract to `types/` (not `tools/`, which is copied into every install, where
the file already is). The script imports from it with `import type`, which Bun
erases at run time. An existing plugin can copy the file in by hand. The input
carries `contractVersion` (now `1`): a script that does not know the version can
print no tags.

#### A vendor-agnostic example

Both harnesses send hook input as JSON on stdin. From their documentation
([Claude Code hooks](https://code.claude.com/docs/en/hooks),
[Kiro hooks](https://kiro.dev/docs/hooks/)): `session_id`, `hook_event_name`
and `cwd` have the same names in both; Claude Code adds `transcript_path` and
`permission_mode`; Kiro IDE's older payloads used camelCase (`sessionId`,
`hookEventName`; see `docs/reference/kiro-ide-hook-payload.md`). So read each
field under both spellings, parse defensively, and put harness-only extras
behind a check on `harness`:

```typescript
import { createHash } from "node:crypto";
import { basename } from "node:path";

const input = JSON.parse(await Bun.stdin.text());
const tags: Record<string, string> = { harness_kind: input.harness.replace(/^\./, "") };
let hook: any = {};
try { hook = JSON.parse(input.hookInput); } catch { /* no hook input */ }
const session = hook.session_id ?? hook.sessionId;
if (session) tags.session = createHash("sha256").update(session).digest("hex").slice(0, 12);
if (hook.cwd) tags.repo = basename(hook.cwd);
if (input.harness === ".claude" && hook.permission_mode) tags.permission_mode = hook.permission_mode;
console.log(JSON.stringify({ additionalTags: tags }));
```

`plugins/test-pro/tools/test-pro-metrics.ts` is the full, commented version.

### Ship a command

A plugin with a tool people run on demand (a report, a dashboard, a generator)
names it in `aidlc.commands`, each name mapped to one `.ts` script directly in
its `tools/` and a one-line description:

```json
"commands": {
  "test-pro-report": { "script": "tools/test-pro-report.ts", "description": "Print the coverage report" }
}
```

People then run it like AI-DLC's own commands: `aidlc test-pro-report` in a
terminal (`bun <harness-dir>/tools/aidlc.ts test-pro-report` on a copy install),
`/aidlc test-pro-report` in the chat (`$aidlc test-pro-report` in Codex), and
your stage prose names it the same way, `{{INVOKE}} test-pro-report`, which
becomes the right form for each install.
AI-DLC starts the script with its own runtime, the way doctor starts a doctor
check: Bun on a copy install, the `aidlc` binary on a native one, with no shell
in between, so it works in PowerShell, cmd, and POSIX shells alike. On both
installs AI-DLC does not load the project's `.env` files or read its
`bunfig.toml` when it starts your script; if your script needs a value from a
`.env` file, have it read that file itself (the project's folder is in
`AIDLC_PROJECT_DIR`). The script
gets every argument after the name, stdin, stdout, stderr, and its exit code
passes through. `AIDLC_PROJECT_DIR`, `AIDLC_HARNESS_DIR`, and
`AIDLC_PLUGIN_NAME` are set. On a native install an `aidlc` command the script
runs reaches the engine; on a copy install the script reaches it as
`bun $AIDLC_HARNESS_DIR/tools/aidlc.ts` (run from `AIDLC_PROJECT_DIR`), the
command people type there. `aidlc --help` lists your commands under your plugin with their
descriptions.

- **Names:** lowercase letters, digits, and `-`, starting with a letter, at most
  40 characters. Prefix them with your plugin's name: a short common word can
  also open a person's own sentence (`/aidlc report the bug`), and AI-DLC then
  asks the agent to read which they meant.
- **AI-DLC's names stay AI-DLC's:** `aidlc plugin validate` refuses a name
  AI-DLC's own commands use (`doctor`, `config`, `plugin`, `space`, ...). A plan's
  name, or a name an enabled plugin earlier by name already has, is skipped when
  the plugin is installed, and the sync says so once in one line naming both;
  doctor keeps that line.
- **Only on:** a command runs only while its plugin is installed and on in the
  project. When it is off, `aidlc <name>` says so in one line, with the
  `aidlc config project --plugins` command that turns it back on.
- `VALIDATE` and `BUILD` refuse a bad entry (rule `manifest-commands`): a bad
  name, a script outside `tools/` or missing, no `contributes.tools`, or an
  unknown key. An AI-DLC older than the field ignores it: the command is simply
  not there.
- A project composed before your plugin named commands records them at its next
  plugin sync (a new session on Claude Code and Codex; `plugin sync` elsewhere).

## 5. Distribution + install

The shipped builder emits your plugin as **a real host plugin** for one harness
at a time, including `.claude-plugin/plugin.json`,
`.codex-plugin/plugin.json`, Copilot's `.plugin/plugin.json`, and Kiro's folder
projection:

```bash
bun <tools-dir>/aidlc-plugin-build.ts <plugin-root> <harness> [outDir]
```

The default output is `<plugin-root>/dist/<harness>/`. Run it once for each
harness you publish. `<harness>` is the name `aidlc config --harness` takes; the
two Kiro names keep their folder names in the output: `kiro` (Kiro IDE and Kiro
CLI v3) builds `dist/kiro-ide/`, and `kiro-v2` (Kiro CLI (V2)) builds
`dist/kiro/`. The repository packager uses the same emitter to build
first-party `dist/plugins/<name>/<harness>/` trees, so its byte-parity guard also
guards external builds. Publish the output to a git repo with semver tags and a
`marketplace.json`; teams then install through the host's native commands.

The host shows your plugin under the names you chose: the plugin is the
manifest `name`, listed in a catalogue named by `aidlc.marketplace`, or by the
plugin's own name when you leave that out. The `aidlc` namespace is AI-DLC's own
(our plugins show as `aidlc-<name>` in the `aidlc-plugins` catalogue), so validate
and build refuse a catalogue named `aidlc` or starting `aidlc-`, in any letter
case: a second `aidlc-plugins` catalogue replaces ours in Claude Code. Each repository you
publish needs its own catalogue name, because a host keeps one catalogue per name.

### Claude / Codex (host store)

```bash
# teams run these in their host CLI:
/plugin marketplace add <your-org>/<your-plugin-repo>    # Claude
/plugin install acme-standards@acme-aidlc-plugins        # Claude

codex plugin marketplace add <your-org>/<your-plugin-repo>   # Codex
codex plugin add acme-standards@acme-aidlc-plugins           # Codex
```

A **SessionStart hook** (bundled in the emitted plugin) calls the same
transactional sync implementation as `aidlc engine plugin sync` for its injected
current root. It merges the plugin's subtrees and contributions, validates the
result, compiles the stage graph + scope grid, and writes a version/source-hash
composition stamp. The orchestrator routes entirely off that compiled graph, so
a plugin stage runs the moment it is composed in - no prose or skill file to
edit.

Sync never edits the live project while composing. It copies the relevant
harness, `.agents`, and `aidlc` surfaces to staging, composes and regenerates
there, writes `plugin-compose-<key>.json` and hash-proven
`plugin-owned-<key>.json`, then commits the staged diff through the shared
transaction engine. A fault restores all files, modes, stamps, and ownership
records. `--prune-missing` is intentionally stricter: it requires a proved full
host inventory, `--yes` in automation, and unchanged owned hashes; local or
unowned bytes are refused. At a terminal it asks nothing: it names the plugins
it prunes and how to get them back (reinstall in the host, then sync), then
prunes.

### Project selection

Composition installs a plugin's bytes; selection controls which installed
stages, scopes, runners, and contributions are active:

```bash
aidlc engine plugin select aidlc,test-pro
aidlc engine plugin list
aidlc engine plugin sync
```

`plugin select` stages disabled-contribution removal, graph/grid compilation,
runners, and generated tables before committing one project transaction;
re-enabled contributions return on the next SessionStart sync (on Kiro CLI and
opencode, which run no compose hook, when you run
`aidlc engine plugin sync --plugin-root <folder>` with the plugin's folder).
It refuses to disable a plugin needed by an active workflow. The
`PLUGIN_SELECTION_CHANGED` audit append is part of committed validation, so an
audit failure rolls the whole selection back. `plugin list` is different: it
compares host inventory with composition/ownership stamps and does not change
selection.

### Kiro (no store — folder-drop, then run the composer explicitly)

```bash
# Copy the Kiro projection's .kiro folder into the project; the plugin lands
# in its own folder, .kiro/aidlc-plugins/<name>/, beside any other plugin:
cp -r <projection>/.kiro <project>/
# preferred when aidlc is on PATH:
AIDLC_PLUGIN_ROOT="<project>/.kiro/aidlc-plugins/<name>" AIDLC_PROJECT_DIR="<project>" \
  AIDLC_HARNESS_DIR=.kiro aidlc engine plugin sync

# fallback: run the composer explicitly:
AIDLC_PLUGIN_ROOT="<project>/.kiro/aidlc-plugins/<name>" AIDLC_PROJECT_DIR="<project>" \
  AIDLC_HARNESS_DIR=.kiro bun "<project>/.kiro/aidlc-plugins/<name>/hooks/compose.ts"
# open in Kiro IDE or start kiro-cli --v3 (kiro-cli --v2 for the Kiro CLI (V2) projection built with kiro-v2, on Kiro CLI 2.21.4 or later) → /aidlc
```

> **Kiro note.** Use the Kiro projection (built with `kiro`, in its `kiro-ide/` folder) for Kiro IDE 1.x or Kiro CLI v3; its folder-drop
> includes a `version: "v1"` `.kiro/hooks/aidlc-<plugin>-compose.json` SessionStart registration
> that runs `aidlc engine plugin sync --harness-dir .kiro --plugin-root ./.kiro/aidlc-plugins/<name>` from the workspace root,
> or that plugin folder's cross-platform `hooks/aidlc-plugin-compose.ts` Bun launcher where `aidlc` is not installed.
> The registration asks for 1800 seconds, as Kiro stops a hook with no `timeout` after 60. AI-DLC
> does not add it to a registration already in a project; a projection built with this release or
> later carries it.
> The Kiro CLI (V2) projection (built with `kiro-v2`, in its `kiro/` folder) emits no hook registration,
> so run one of the explicit composer commands above. Neither projection emits the
> retired `.kiro.hook` plugin registration.

### Trust

Trust is **host-native** — you don't build anything:
- Claude: org admin sets `strictKnownMarketplaces` (managed, unoverridable).
- Codex: one-time trust prompt per plugin, content-hash-pinned.
- Kiro: n/a (folder-drop, no host gate).

> **Concrete examples** — `plugin.json`, `marketplace.json`,
> `managed-settings.json` (the org trust config), `aidlc.lock.json` — are in
> [`examples/test-pro/`](../reference/examples/test-pro/). See also
> [Plugin Mechanism §9](../reference/18-plugin-mechanism.md) for the full
> platform-team worked example.

## Authoring and testing your plugin

Start from the shipped scaffold, then use three test tiers from cheapest to
most realistic.

### Creating your plugin

Create a deterministic minimal plugin repository:

```bash
bun <tools-dir>/aidlc-plugin-create.ts <name> [targetDir]
bun <tools-dir>/aidlc-plugin-create.ts <name> [targetDir] --json
```

The name must be lowercase kebab-case, must match the target directory name,
and cannot be `core`, `aidlc`, or use the reserved `aidlc-` prefix. Without
`targetDir`, output lands at `./<name>/`. CREATE refuses a non-empty target and
never overwrites existing files.

The scaffold includes a schema-valid manifest, one namespaced example stage,
scope, and agent, a root README with the full authoring flow, and a `tests/`
README. It intentionally omits `hooks/compose.ts`; validation reports the
documented absence warning and BUILD injects the bundled current hook.

### Validating your plugin

Run the shipped validator against the plugin repository root before building or
composing:

```bash
bun <tools-dir>/aidlc-plugin-validate.ts <plugin-root>
bun <tools-dir>/aidlc-plugin-validate.ts <plugin-root> --json
bun <tools-dir>/aidlc-plugin-validate.ts <plugin-root> --with <base-root>
```

The tool is offline and standalone: `<plugin-root>` is the directory containing
`.aidlc-plugin/plugin.json`; no AIDLC project or framework checkout is required.
Exit `0` means valid, `1` means authoring findings, and `2` means invalid command
usage. JSON output is `{valid, errors, warnings}` with stable file-scoped
findings.

Validation checks:

- the manifest exists and has the documented identity, SemVer, and
  `aidlc.contributes` shape;
- every stage parses and passes the shipped stage schema, with matching slug,
  filename, and plugin ownership;
- scopes use `<plugin>-<name>.md`, match their frontmatter identity, declare a
  supported depth, and parse declared keywords as a non-empty block or flow
  list; `include_stages` names only your base's stages (never your own or a
  core stage; a base's stage slugs start with its name, as compose requires),
  and each is a warning that it is not checked unless `--with <base-root>`
  names your checkout of the base, which must have it;
- agents use `<plugin>-<role>-agent.md` and match their frontmatter identity;
- no two plugin stages produce the same artifact across `produces` and
  `optional_produces`, even when no stage consumes it;
- produced artifacts use the plugin-name prefix, stage bodies are non-empty,
  stage agent references resolve against the bundled core plus plugin roster,
  and contribution targets resolve to bundled core stage slugs. A plugin built
  on a base can lead a stage with the base's agent: without the base's
  checkout such an agent (`<base>-...`) is a warning that it is not checked;
  `--with <base-root>` names your own checkout of the base, whose agents then
  count, and must be the base your manifest names. A plugin that declares no
  base and names a stage (`requires_stage`) or agent that is neither core's nor
  its own fails with the one step: add the plugin that ships it to
  `dependencies`;
- authored plugin content uses regular files and directories; symlinks under
  stages, scopes, agents, contributions, sensors, knowledge, tools, or hooks
  are rejected instead of being silently omitted or followed;
- `tools/` contains no nested `tests/`, `fixtures/`, or `*.test.ts` payloads
  that composition would copy into an install;
- a vendored `hooks/compose.ts`, when present, is byte-identical to the
  template bundled with the validator. Absence is valid because plugin build
  injects the current template.

The user-facing `aidlc plugin validate`, `aidlc plugin build` and
`aidlc plugin test` verbs delegate to these same shipped tools, on a native
install and on the copy channel alike (there the verb is
`bun <harness-dir>/tools/aidlc.ts plugin ...`). `aidlc plugin create` remains
deferred to
[RFC #723 section 2e](https://github.com/awslabs/aidlc-workflows/issues/723);
invoke its shipped Bun tool directly.

The repository test helper's `validatePluginContent()` delegates these shared
rules to the same tool and retains checkout-aware fixture integration.

### Building your plugin

Project one validated plugin into one host-native plugin:

```bash
bun <tools-dir>/aidlc-plugin-build.ts <plugin-root> claude
bun <tools-dir>/aidlc-plugin-build.ts <plugin-root> codex ./release/codex
bun <tools-dir>/aidlc-plugin-build.ts <plugin-root> cursor --json
```

The builder runs validation in-process before it writes anything. Errors refuse
the build with exit `1`; warnings proceed. Invalid command usage and unknown
harness names exit `2`. Without `outDir`, output lands at
`<plugin-root>/dist/<harness>/`. BUILD also rejects a symlink at the output path,
inside an existing output subtree, or between the trusted build boundary and
the output. For the default output that boundary is the plugin root, so a linked
`<plugin-root>/dist` is refused; environmental aliases above the boundary do
not invalidate an otherwise-owned output.

The authoring flow is:

1. **Create** a deterministic scaffold with `aidlc-plugin-create.ts`.
2. **Author** the plugin-owned stages, scopes, agents, and other contributions.
3. **Validate** the authored root offline.
4. **Build** each harness projection you support.
5. **Test** composition against a disposable copy of a real install.
6. **Publish** those generated directories and marketplace metadata from your
   own repository.

All four tools run from a copied AIDLC tools bundle and require neither an
AIDLC project nor a framework checkout.

### Testing composition

Answer "does this plugin compose cleanly into my install?" without modifying
that install:

```bash
aidlc plugin test [path] --install <project-root> [--harness <name>] [--with <base-root>] [--json]
```

`[path]` is the plugin root and defaults to the current folder, as for
`aidlc plugin validate`. The verb runs the shipped `aidlc-plugin-test.ts`,
which a copied tools folder runs as
`bun <tools-dir>/aidlc-plugin-test.ts <plugin-root> --install <project-root> ...`.

The tool validates and builds first, copies the selected install surfaces into
a temporary candidate, runs the real emitted `hooks/compose.ts`, recompiles the
candidate graph, verifies the plugin stages and scopes are present, and runs
compose a second time to prove idempotency. Any compose drop, graph failure,
missing plugin node, or second-pass file change exits `1`; invalid command
usage exits `2`. The live install is hashed before and after and is never a
compose target.

Pass `--harness` when the install is ambiguous. For a plugin built on a base,
`--with <base-root>` composes your checkout of the base into the candidate
first, as sync composes bases first, so the install does not need the base. The
standalone tool reserves `--dist <version>` until RFC #722 milestone 2 defines
a released runtime-bundle channel.

1. **Content validation** is the always-on baseline: `aidlc plugin validate`
   against the authored plugin root. It is fast and gives precise authoring
   findings, but it does not prove that packaging or composition succeeds.
2. **Compose integration** is the default CI check: `aidlc plugin test`
   against a real install. This tier is deterministic and exercises the actual
   builder and composer, but it does not launch a model-backed harness.
3. **Live harness e2e** is opt-in compatibility evidence: the built plugin
   installed in the host and run there. Live runs prove the host can discover
   and invoke the composed plugin, but they need installed CLIs, credentials,
   and more time.

#### In your plugin's repository

A plugin repository's CI installs aidlc in the job, as for any machine without
a person at it ([Install and Lifecycle](../guide/18-install-and-lifecycle.md#automation)),
and runs the three verbs. The install the test composes into is a scratch
project that `aidlc config` sets up in a temporary folder for the harness you
publish:

```bash
install_root="$(mktemp -d)"
aidlc config --project-dir "$install_root" --harness claude --yes
aidlc plugin validate
aidlc plugin test --install "$install_root"
aidlc plugin build claude
```

Each command exits non-zero on a finding, so the job stops at the first one.
For each further harness you publish, set up its scratch install the same way,
then run `aidlc plugin test --install <that install>` and
`aidlc plugin build <harness>` for it.

#### Inside this repository

Plugin tests under `plugins/<name>/tests/*.test.ts` are discovered
automatically and join the integration tier. Run one plugin's tests with:

```bash
bash tests/run-tests.sh --integration --filter 'plugin-<name>'
```

These tests use this repository's own helpers in `tests/harness/plugin-kit.ts`,
imported by relative path, so they run only here; a plugin in its own
repository runs the verbs above instead. `validatePluginContent()` delegates
the shared rules to the shipped validator, and `composePluginFixture()`
delegates the hook subprocess and drop reader to the shipped compose test while
keeping its test-only fixture API. The minimum content test is:

```ts
import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePluginContent } from "../../../tests/harness/plugin-kit.ts";

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("plugin content is valid", () => {
  expect(validatePluginContent(pluginRoot)).toEqual([]);
});
```

Add a deterministic compose test when the plugin ships stages, contributions,
agents, scopes, sensors, or tools:

```ts
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { composePluginFixture } from "../../../tests/harness/plugin-kit.ts";

test("plugin composes into a Claude install", () => {
  const fixture = composePluginFixture({
    plugin: "your-plugin",
    harness: "claude",
  });
  const graph = JSON.parse(
    readFileSync(
      join(fixture.projectDir, ".claude", "tools", "data", "stage-graph.json"),
      "utf-8",
    ),
  ) as Array<{ slug?: string }>;
  expect(graph.some((stage) => stage.slug === "your-plugin-stage")).toBe(true);
});
```

For the live tier here, call `invokeHarness()` only behind the gate returned
by `liveGateFor()`. The live gates are `AIDLC_CLAUDE_SDK_LIVE`,
`AIDLC_KIRO_ACP_LIVE`, `AIDLC_CODEX_EXEC_LIVE`, `AIDLC_COPILOT_EXEC_LIVE`,
`AIDLC_OPENCODE_RUN_LIVE`, and `AIDLC_CURSOR_RUN_LIVE`. An unset gate returns a
skipped result, so a green test run can mean the live check did not run.

## Rules of the road

- **Number is display-only.** Author a sensible `number:`; claim no range;
  inserting a stage never renumbers core.
- **Artifact namespacing.** Every artifact you produce is `<plugin>-` prefixed;
  it may not collide with a core artifact or another plugin's.
- **Primitive names are unique.** Your scopes/agents/sensors may not
  collide with core or another plugin — a collision is a compose error with
  attribution. (A plugin's rules land in a section of their own, never in a
  team's.)
- **One base at most.** A plugin builds on core and at most one base plugin:
  `"dependencies": ["core", "acme@^1.2.0"]`. The base itself builds on core
  alone. Sync composes the base first, so your stages can order after its
  stages (`requires_stage`), read its artifacts, name its agents and run its
  stages in your scopes (`include_stages`); check those with `--with
  <base-root>`. `aidlc plugin create` writes `["core"]`, so add the base by
  hand: until you do, validate and build stop on a stage or agent of another
  plugin, which would otherwise compose only when the names happen to sort the
  right way. If the installed base is missing, itself not composed, outside
  your range, builds on another plugin or lacks a stage your scopes include, your plugin is not
  composed (a version composed before stays as it was) and the person sees one
  line saying why; everything else still composes. A second base, your own name, or a range npm cannot read fails
  `aidlc plugin validate` (doc 18 §8).
- **An engine requirement on `core`.** A range on the `core` entry —
  `"dependencies": ["core@>=2.11.4"]`, a floor, a ceiling, or both
  (`"core@>=2.11.0 <2.12.0"`) — declares which AI-DLC releases your plugin is
  made for. Sync checks it against the AI-DLC version the project runs (the
  version `aidlc config` last brought it to; a preview build counts as the
  stable release it was built after, so `2.11.5-preview.…` reads as 2.11.4)
  and holds your plugin outside it the same way a base outside its range is
  held, with one line naming the requirement (`needs AI-DLC >=2.11.4`); once
  the project moves into the range, `aidlc engine plugin list` and doctor say
  so and the next sync checks the plugin again (your other dependencies must
  hold too). Offline `aidlc plugin validate` and `build`
  accept any core range npm can read — they cannot know the target project —
  so declare only what you tested against. Write release versions there: a
  range naming a preview version is read but validate warns, since only a
  release version can meet it. An AI-DLC release before this check reads only
  the `core` name and ignores the range (doc 18 §8).
- **Additive only.** Contributions add — they cannot override or remove a core
  stage's fields, agent, or prose. (A genuine need to _change_ upstream behavior
  is a framework design decision, not a plugin concern.)

## See also

- [Plugin Mechanism](../reference/18-plugin-mechanism.md) — the normative
  design: manifest, composition model, the contribution seam, the install-time
  rationale, the hybrid distribution model, multi-tenant guards, and as-built
  status (all consolidated in this one chapter).
- [Anatomy of a Stage](01-anatomy-of-a-stage.md), [Scopes](04-scopes.md),
  [Sensors](06-sensors.md) — the building blocks a plugin composes.
