# Rule System

> Audience: Tier 2/3 (team adopter, framework contributor).

This chapter is the schema-level reference for the rule system: where rule files live, how scope is derived, how the inheritance chain resolves, and which frontmatter fields are valid. It is the spec the resolver (`aidlc-graph.ts compile`) and the doctor rule-drift check read against. Rules are the feedforward half of the control loop; [Sensor System](07-sensor-system.md) covers the deterministic-verification half they pair with. For the user-facing walkthrough: the learning-loop ritual, the banking worked example, and how a confirmed learning lands in a rule file; see [Rules and the Learning Loop](../guide/09-rules-and-the-learning-loop.md) in the User Guide.

## Layout

Rules live in the active space memory layer at `aidlc/spaces/<active-space>/memory/` (one hand-editable set at the workspace root, read by every harness via its native include: Claude `@`-import stub, Kiro CLI agent resources, Kiro IDE always-included steering that carries the memory text, the engine's per-step rules delivery on Codex, Cursor's always-applied `.cursor/rules/aidlc.mdc` rule, the opencode `instructions` glob, Copilot `AGENTS.md` `@`-imports) with neutral scope-named files:

```
aidlc/spaces/<active-space>/memory/
├── org.md
├── team.md
├── project.md
└── phases/
    ├── ideation.md
    ├── inception.md
    ├── construction.md
    └── operation.md
```

The layout consolidates team-authored harness config (formerly in a separate practices namespace) and self-learning guardrails (formerly two-deep) into a single active space memory directory at `aidlc/spaces/<active-space>/memory/`.

## Filename-derived scope

Rule files do **not** carry a `scope:` frontmatter field. Scope is derived from the filename:

| Filename pattern | Scope |
|---|---|
| `org.md` | `org` |
| `team.md` | `team` |
| `project.md` | `project` |
| `phases/<phase>.md` | `phase` (phase value = filename) |

Org, team, project, and phase rules carry no path-scoping frontmatter — pull authoring puts the relationship on the stage side. Org / team / project apply to every stage as universal defaults (filename-derived); the matching phase rule attaches because the stage's frontmatter `phase: <name>` field is the pull import for `phases/<name>.md`.

## Five-layer inheritance

Rules resolve through a five-layer chain at workflow start:

```
org → team → project → phase → stage
```

Org carries your organization's defaults (AI-DLC ships a starting file); team and project layers extend with team-affirmed and project-specialised content. Phase is orthogonal: it attaches the matching `phases/<name>.md` rule because the stage already declared `phase: <name>` in its frontmatter (the same authoring direction as `requires_stage` and `consumes`). Stage rules are reserved-for-future-use; when authored, each `aidlc-stage-<slug>.md` will attach via the stage's `slug:` declaration. Cross-link to [01-architecture.md § Configuration layers](01-architecture.md) for the broader two-axis configuration model this chain operationalises.

The compile output (`stage-graph.json` per-stage `rules_in_context` field) bakes the resolved chain into each stage node. Runtime never walks the chain — the compile owns resolution.

On a copy install the copied tree leaves `team.md` and `project.md` out, so a copy never replaces the team's own. Every compile there (the setup, a refresh, `graph compile` and its `--check`) names for every stage each of the two the project holds, and until the project's first piece of work puts them in, the copy AI-DLC ships for a missing one, which holds no rule (`teamRuleFolders` and `teamFileSeed` in `aidlc-graph.ts`). Until that first piece of work, a stage in the `default` space reads that copy in place of a missing one; after it, a file the graph names that is no longer there stops the stage. For a rules file of the `default` space, AI-DLC then offers to bring it back from the last commit or, where git has no copy of it, to put its starting copy there, and carries on after a yes; otherwise, and in a run nobody attends, the line names git's own ways to put it back.

## Strict-additive runtime model

`rules_in_context` lists AI-DLC's own rules for every agent first (the `## Rules every agent follows` section of the installed stage protocol), then every applicable rule. Org, team, and project rules concatenate; one thing drops at runtime: where a step carries that section, the copy of it that a new `org.md` keeps for an older AI-DLC is left out of `org.md`'s text (an exact match, line endings aside; a copy the team changed is sent whole). The phase rule attaches when the rule's filename matches the stage's `phase:` declaration - no glob filter, no concrete-path synthesis. The engine reads each substantive rule file from the active space and sends its text, without its HTML comment blocks (the notes the shipped templates leave for the person who edits them), as `rules_content` on the stage's `run-stage` when it fits beside it (most stages on most harnesses); when it does not fit, the text arrives first through one or more bounded `load-steering` directives (most stages on Copilot, whose directive budget is smaller); when the chat already holds this exact bundle, the `run-stage` names it as `rules_held` and carries no text, and when it holds only some of the files (Claude Code and Kiro IDE, after a rule file changed mid-chat), the step names the bundle and carries the text of the others. Continuation tokens carry an integrity MAC keyed by a random, machine-local secret under the active intent's gitignored `.aidlc-*` runtime state, or under the clone-local session runtime before an intent exists; the token binds the stage, workflow state, rule bundle, route, and next part and cannot be re-signed from the public project path. A fresh `next` lazily mints the key when needed. There is no size-based path fallback. Empty templates are dropped, while unreadable or invalid required rules stop with repair guidance. A space other than `default` that lacks one of the framework's phase rule files (a space made before `space create` copied them in has none) is given the framework's copies when a stage needs one, never over a file that is there. Delivery repeats every stage, so a learning admitted mid-workflow reaches the next stage.

The §13 Learnings Ritual asks the orchestrator to screen for conflicts (a narrower scope contradicting broader policy) at the memory gate before a learning reaches the resolver. The check is section-level: when a proposed dated learning entry is about to be written to `memory/project.md` (or `memory/team.md`), the orchestrator compares it against `memory/org.md`'s matching heading via an LLM check; if a conflict is found, the user **revises, skips, or escalates** (there is no override path). Only conflict-clear or user-escalated selections reach `aidlc-learnings.ts persist`, which does not read `org.md` or independently judge the comparison. The check is therefore an audit aid, not a deterministic enforcement boundary. Practices-discovery's affirmation gate is the other admission gate, but its promotion is a deterministic section-replace (`aidlc-state.ts practices-promote`) legitimised by the user's affirmation — it does not run the automated org-conflict check. Post-write drift between org and team/project content is surfaced separately by the doctor's rule-drift row (below).

This design replaces the earlier `enforcement: enforced` keyword and `overrides:` block model. Both keywords are removed from the schema. Frontmatter parsing tolerates them under the unknown-key policy below: they pass through without an error, and the resolver ignores them.

The doctor rule-drift check surfaces post-write drift on demand: when org rules change after team or project content has already landed on disk, doctor deterministically finds `##` headings that the team/project practice files (`memory/team.md`, `memory/project.md`) share with a *populated* org heading and surfaces each overlap as an advisory candidate — file, section, and the quoted org sentence — rendered `Rule drift: N team/project rule(s) overlap org policy (review for contradiction)`. Overlaps from a stale file are removed from that live count and reported separately as `Rule drift: N stale-suppressed`. Doctor itself runs no LLM: detection is byte-reproducible heading/string work. The contradiction verdict — the same section-level LLM check the admission gates run — is the consuming orchestrator's at observation-time, non-blocking. The human then revises, escalates, or accepts the surfaced drift.

## `pairing:` field

Rules MAY pair with a deterministic sensor from `.claude/sensors/aidlc-*.md`:

```yaml
---
pairing: aidlc-required-sections
---
# or
pairing: feedforward-only
---
```

Valid values:

- `feedforward-only` — explicit declaration that the rule has no sensor companion (the framework cannot verify it deterministically).
- `aidlc-<sensor-id>` - the sensor's manifest file stem, as in `pairing: aidlc-required-sections` for the sensor whose `id:` is `required-sections`; any other value that does not start with `aidlc-` is refused when the rule loads. Doctor strips the prefix before matching.

The doctor paired-coverage row counts paired-vs-feedforward-only rules and surfaces unpaired rules as a coverage gap (see [Rule-drift detection](#rule-drift-detection)).

## Lifecycle fields

Every rule file MAY declare file-level lifecycle metadata:

```yaml
---
status: active
stale_after: 2026-12-31
---
```

- `status` accepts exactly `active`, `deprecated`, or `draft`. `deprecated` makes the file stale; `active` and `draft` do not.
- `stale_after` must be a real calendar date in `YYYY-MM-DD` form. A file becomes stale only when the current UTC date is strictly greater than that value, so the `stale_after` day itself remains live.
- Lifecycle applies to the whole file, not individual headings. A stale team/project file's org-heading overlaps move from the live rule-drift count into the separate passing `stale-suppressed` row.

Both fields are optional, and invalid values stop rule loading with an error that names the file. They are valid on org, team, project, and phase rule files, although the Tier-1 deterministic consumer is deliberately limited to suppressing team/project overlaps in `/aidlc --doctor`; lifecycle metadata does not remove any rule from the strict-additive runtime bundle.

### Choosing a `stale_after` date

AI-DLC sets no date for you: a rule file without `stale_after` never goes stale by date. A team that wants a common starting point, or a plugin that uses the field for its own documents, can count from the day the text was last checked:

| What the file holds | Suggested review after |
|---|---|
| Runbooks and other operational steps | 30 to 90 days |
| Specs and designs | 90 days |
| Decision records and organization rules | 180 days or more |
| Anything else | 90 days |

These are suggestions, and AI-DLC applies none of them. A passed date means "check this again", not "this is wrong", so a tool of yours that reads the field should report it without failing, as doctor does. A check that fails on a date stops a pull request that never touched the file.

## Rule-drift detection

`/aidlc --doctor` ships two advisory rows that observe rule/sensor state. Both are read-only, and what they find passes: neither finding changes the health-check exit code. A check that cannot run (a rule file fails to load or validate) reads `Rule drift: check failed` or `Paired sensor coverage: check failed` and fails, naming the error. Doctor is cold-safe: the `GUARDRAIL_LOADED` audit row the paired-coverage check emits is written only when an audit shard already exists. On a fresh shell with no intent yet, doctor prints the rows but emits nothing and creates no files. A third row, **Rules some stages can't see**, is a warning: it says when a rules file in `aidlc/spaces/default/memory/` is not reaching some stages (`ruleFilesNotHanded` in `aidlc-graph.ts`), and it does not change the exit code either.

- **Rule drift**: for each team/project practice file (`memory/team.md`, `memory/project.md`), doctor finds `##` headings that also appear under a *populated* heading in `memory/org.md` and surfaces each overlap as a candidate pair: file, section, and the first org sentence quoted verbatim. Headings whose org body is empty (e.g. the starting file's `## Forbidden`, `## Mandated`, `## Corrections`, which hold only HTML comments) do not count: the overlap must carry content on both sides. Live overlaps render in the existing review-for-contradiction row; overlaps from files whose lifecycle is stale render in one separate `Rule drift: N stale-suppressed` advisory row with the same inline detail. The count N in each row is the number of *structural* candidate pairs, not LLM-confirmed contradictions: doctor detects deterministically; the contradiction verdict is the orchestrator-LLM's at observation time (see the [strict-additive section](#strict-additive-runtime-model)).
- **Paired sensor coverage**: for each rule carrying `pairing: aidlc-<sensor-id>`, doctor strips the `aidlc-` prefix and confirms the named sensor exists in at least one stage's resolved sensor set (`sensors_applicable`). The row reads `Paired sensor coverage: P/(M-X) guardrails paired (X feedforward-only)`, where M is the rules carrying a `pairing:` value, X is the feedforward-only rules (which never need a sensor), and P is the rules whose named sensor resolves; unpaired rules (sensor id named but bound by no stage) are listed inline. This is a **file-existence check, not a semantic one**: it confirms the binding resolves, not that the sensor fits the rule. The row emits the `GUARDRAIL_LOADED` audit event once per run on an initialized project (the emit is suppressed on a pristine project with no audit shard; see the cold-safe note above). On finished work (`Status: Completed` or `Archived`, with no `--single` stage run open on it) the row still prints and nothing is emitted, so doctor leaves that work's audit as it is.

## Forward-compat policy

Rule frontmatter is forward-compatible by additive extension:

- New fields land as additive — existing rule lines never need rewriting.
- Consumers MUST tolerate unknown frontmatter keys (ignore + pass through). This is how legacy `enforcement:` / `overrides:` keys (if present in user-extension overlays) load without error.
- Rule body conventions (sections like `## Forbidden`, `## Mandated`) follow the existing guardrail conventions.
- The Learnings Ritual (the memory gate) writes each confirmed learning as a practice directly into the space memory files — `memory/project.md` (default) and `memory/team.md` (one-click promote; no org-scope write) — as a dated practice under the topical heading the orchestrator routes it to (for example `## Corrections`, `## Testing Posture`, `## Forbidden`). A confirmed learning *is* a practice: these are the same files practices-discovery affirms, not a separate `*-learnings.md` surface. The resolver sorts them on the clean integer chain `SCOPE_PRIORITY` (org:0, team:1, project:2, phase:3) — there are no fractional 1.5 / 2.5 tiers. The orchestrator performs the admission conflict-check described under `## Strict-additive runtime model` above (single proposed dated entry vs `memory/org.md`'s matching section; revise / skip / escalate, no override path), then `aidlc-learnings.ts persist` writes the selections it receives without re-running that comparison.

## Next Steps

- **Sensors** — the deterministic half a rule can pair with via
  `pairing:`. See [Sensor System](07-sensor-system.md).
- **The compile boundary** — how `rules_in_context` is resolved once at
  workflow start and read off the graph node throughout the workflow.
  See [Plane Architecture](02-plane-architecture.md).
- **The learning loop in practice** — the `memory.md` diary, the
  approval-gate ritual, and the banking worked example. See [Rules and the
  Learning Loop](../guide/09-rules-and-the-learning-loop.md) in the User
  Guide.
- **The two-axis configuration model** — the broader routing principle
  this five-layer chain operationalises. See
  [Architecture § Configuration layers](01-architecture.md).
