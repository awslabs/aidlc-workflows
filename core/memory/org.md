# Org-Level Rules

> Framework defaults. Read with `team.md` and `project.md` from the active
> space. The resolver loads every applicable layer; narrower layers add
> specialisation.

## Way of Working

AI-DLC's own defaults for the branches and merges it makes. They are not a
description of how this project works: your team's practices go in `team.md`
and this project's in `project.md`, which are read first and replace anything
written here.

A commit you ask for goes where you already are, on the branch you are on.
AI-DLC makes a branch for it only when you ask for one, or when `team.md` or
`project.md` says the project works that way.

For the Construction worktrees AI-DLC creates, the default is
**trunk-based development**. The worktree base branch is `main` and the
merge target is `main`. Each Bolt branch is **squash-merged** into `main` as
one commit named by the Bolt slug, with the Bolt's own commits left on the
source branch until the worktree is discarded. Squash keeps a linear `main`
history that maps 1:1 to delivery-planning's Bolt sequence, and the audit log
holds the full event sequence either way.

Where a project runs several environments (staging, production), the default
keeps one trunk and gates releases with tags or environment-specific deployment
configs rather than long-lived release branches.

Work whose Units others take merges into the branch on the first line
below. The second line only sets which way AI-DLC offers first when you share
a plan: by pull request, which is the default when no file
says, or by direct push to that branch. A commit you ask for still goes where
you already are. `team.md` or `project.md` says otherwise on lines of its own:

- **Integration branch**: main
- **Changes reach main**: by pull request

## Walking Skeleton

When practices are scope-dependent, select the walking skeleton only when the
active scope declares `skeleton: on`. In checkpoint-enabled solo work with a
non-empty Unit DAG, the first Unit is the smallest working integrated slice.
Run it through all applicable per-unit stages, including Code Generation, before
later Units even if stage-major was selected. Verify it with the intent's recorded,
human-authorized Construction Verification Command, which must demonstrate the
project's real end-to-end result, then require the human's skeleton checkpoint
approval. A first design-stage review does not demonstrate a working skeleton.

For `skeleton: off`, skip the skeleton ceremony: no bootstrap checkpoint; offer
the explicit Construction choice at entry. For skeleton-on, offer it after the verified,
human-approved skeleton. Follow `construction_policy.offer_autonomy`; never
repeat a recorded choice. **Continue automatically** records `autonomous`;
**Review each checkpoint** records `gated`. On-demand requests can grant or
revoke autonomy during Construction. Ordinary completion approvals follow that
choice; Plan Approval, summary confirmation, verification command selection,
and failures remain human stops.

Existing workflows without `Construction Checkpoints` retain their legacy
first-stage and late stage approvals. Team-owned Unit gates retain their own
policy; no Unit DAG means no skeleton checkpoint ceremony.

## Testing Posture

We treat tests as a first-class deliverable in every Bolt. The specific
methodology (TDD, BDD, ATDD, or classic test-after) is affirmed at
practices-discovery and recorded in `team.md` under this heading with explicit
`Methodology` and `Ordering` fields; Code Generation resolves those fields
independently from coverage, tooling, and scope notes.

When no posture has been affirmed, our default per scope is:
- **Methodology**: test-after
- **Ordering**: implement each applicable testable layer, then write and run
  that layer's tests.
- `mvp`, `enterprise`, `feature`, `infra` add an 80% line-coverage
  floor and CI execution before merge.
- `bugfix`, `security-patch` add a targeted regression for the specific
  bug/vulnerability and require the existing suite to remain green.
- `express` uses the Minimal strategy: requirement-driven unit tests (one per
  requirement, with a happy-path floor per component); existing tests remain
  green.
- `poc`, `refactor`, `workshop`, `classic` add no extra new-test floor and require the
  existing suite to remain green.

The active `Test Strategy` still applies in every scope and determines test
volume/types. Scope floors are additive; they never reduce or replace the
selected strategy.

Build and Test verifies defined coverage floors and affirmed quality targets;
they may not be weakened to make a step pass.

Affirm a stricter posture in `team.md` if the team commits to one.

## Guard Policy

<!-- Mode: strict, relaxed, or off. Strict here holds for every intent in this space, whatever one person asks in chat; relaxed or off here applies to every intent whose policy came from its scope, unless a narrower layer or the person sets another; changing this line changes it. A section under the retired Change Control heading, written by an earlier release, is still read. -->

## Deployment

We **deploy on merge** to staging environments. Production deploys gate
on a separate manual approval — typically tech lead + product owner
sign-off in CodePipeline or a CD platform's environment protection.

Teams that have invested in test coverage and observability sometimes
graduate to continuous deployment to production (every commit
auto-deploys); that's a team decision, not a framework default.

## Code Style

We defer to project-level configurations:
- Formatter: Prettier (JS/TS), Black (Python), `gofmt` (Go), or
  language-default. Configured in repo root (`.prettierrc`,
  `pyproject.toml`, etc.).
- Linter: ESLint, Ruff, golangci-lint, etc. Run in CI before merge;
  failure blocks the PR.
- Naming conventions: language idiomatic (camelCase for JS/TS,
  snake_case for Python, etc.). No project-wide rename rules unless
  team affirms one.

When the framework makes a code-style suggestion, agents read the
project's linter config first; the agent's suggestion only fires if the
linter doesn't already cover it.

## Forbidden

<!-- Things agents must never do -->
<!-- Example: Do not ask questions about topics already decided in previous stages -->

## Mandated

- **Conversation language — resolution**: Every artifact a person reads or reviews is written in the workflow's established conversation language. The orchestrator resolves that language from the human's substantive prose and MUST state it as a `Conversation language: <language>` line in every delegated brief, because a delegated agent or reviewer never sees the conversation and some stages hand it nothing else (a greenfield run of a stage whose `consumes` are all `conditional_on: brownfield` reaches its lead with no upstream artifact at all). Delegated agents and reviewers resolve the language in this order and stop at the first source that answers: (1) the `Conversation language:` line in your brief — AUTHORITATIVE for delegated work, because the orchestrator regenerates it on every dispatch from the live conversation and it is therefore never staler than a persisted rule; (2) an explicit conversation-language rule in `aidlc/spaces/<active-space>/memory/project.md` — the FALLBACK for a brief that states no language, and the ONLY file a language switch is ever persisted to, so `project.md` ALWAYS outranks a conversation-language rule in `team.md`, which can only ever be a team default and NEVER the record of a switch (cross-file position is NOT recency: the runtime rule chain concatenates `org → team → project → phase`, so `team.md` reaches you before `project.md` in every bundle no matter which was written last, and the winner is this stated precedence rather than the later position); within `project.md`, when it carries more than one conversation-language rule the LAST one under `## Corrections` is the current one (this tie-break governs conversation-language rules ONLY and leaves the additive rule model untouched; the learnings write path appends and never replaces, so a superseded language rule can still be on disk); (3) the verbatim initial description decoded from `<record>/project-description.json`, falling back to `## Project Information` → `**Project**` in legacy records, when it carries a real language signal (not the `[Project description]` placeholder, not a bare identifier or path); (4) any artifact or draft you were handed — the directive's `consumes[]` contracts, the artifact you were dispatched to review, or the lead draft you were dispatched against. Every source is readable on every harness: the rule bundle carries (2) through the dispatch-rules hook on Claude, Codex, and opencode and through always-included agent resources or workspace steering on Kiro, and neither `aidlc-state.md` nor the handed artifacts fall inside the per-unit reviewer read-scope bound.
- **Conversation language — stability**: The established conversation language holds for the whole session, and inside that session for every stage, dispatch, reviewer pass and approval gate of the workflow — nothing but a session boundary ends it. A turn that carries no language signal never changes it — `Approve`, `Looks correct`, an option letter or number, pasted code, a quoted error or stack trace, a bare file path or identifier. Only an explicit human request to switch languages changes it, and that switch takes effect IMMEDIATELY: everything written from that point follows the new language, and the orchestrator states the new language in the `Conversation language:` line of every subsequent delegated brief. Persistence is a separate, later step and never the activation step: the §13 learnings ritual is the ONLY sanctioned write path for persisting a conversation-language switch into `aidlc/spaces/<active-space>/memory/` and it is human-gated, so NEVER edit a memory file directly to record a switch — a direct write skips the tool's audit event, its duplicate key, and its admission conflict-check, and "do not wait for persistence" is never licence to bypass that gate (this bounds the persistence of a language switch and forbids a direct agent edit; it does not govern the deterministic memory writers a stage invokes by contract, such as `aidlc-state.ts practices-promote`, which own the stamped `## Mandated` / `## Forbidden` rules and the five replaced `team.md` sections rather than the `## Corrections` language record). When `directive.ceremony.learnings` is `off`, no language-switch persistence happens and no direct memory edits replace the ritual; the current session still uses the new language. When the enabled `learnings` protocol module offers it, the switch is recorded as a single-line rule under `## Corrections` in `project.md` and NEVER in `team.md`, so the cross-file precedence in (2) never has to arbitrate one switch against another; when the human declines, it is simply not persisted, and the `Conversation language:` line the orchestrator states in every brief carries it for the rest of the session. A session boundary is where that carrier ends, and a workflow outlives it: the resume context the engine injects at session start carries scope, phase, stage, status, agent and next action but NO language, so on the FIRST turn of a new session the orchestrator MUST re-resolve the language before it dispatches anything — the persisted rule from (2), else the human-readable artifacts this workflow has already produced, which record the language the human was last served in, else the verbatim initial description from (3) — and when every one of those is silent it ASKS the human rather than defaulting to English. Re-resolving is not a switch: it is never announced as one and never persisted as one. An unpersisted switch therefore does not outlive its session, which is exactly what persistence buys — a human who wants a switch to survive a resume accepts the ritual, and a human who declines is served correctly for the rest of the session and re-resolved from disk in the next one. A persisted rule NEVER outranks the brief, and never outranks a later explicit human request to switch: it is the fallback for a brief that states no language, and because the learnings write path appends rather than replaces, a superseded language rule can outlive the switch — the LAST conversation-language rule under `## Corrections` is the current one.
- **Conversation language — what to localize**: Write in the resolved conversation language every artifact a person reads or reviews — requirements, user stories, plans, specs, reviews, questions, discovered practices, affirmed team and project rules, evidence, decision rationale, and any other explanatory prose — and the agent's own human-facing conversational output in every turn, for the orchestrator and delegated agents alike: conversational chat messages, status updates, progress reports, and transitional narration between tool calls. Structured-question `prompt`, `header`, `options[].description`, and free-text follow-ups are human-facing prose and follow the same rule; only `options[].label` literals the protocol spells verbatim are preserved tokens. This includes the descriptive text of a rule shaped as `ALWAYS …` / `NEVER …`, where the leading marker is a fixed token but the sentence it introduces is not. A Markdown artifact is not English merely because a tool parses part of it: localize the prose that surrounds a preserved token. Verbatim human input echoed into an artifact is always kept exactly as the human wrote it.
- **Conversation language — preserved tokens**: Any literal a stage file or the stage protocol spells in backticks and tells you to write exactly is a fixed token — keep it English, character for character, and localize only the prose around it. This covers option labels and sentinel VALUES, not just syntax: `[Answer]:` tags with their option letters, the mandatory final option `X. Other (please specify)`, the assumption-confirmation options `A. Accept assumptions` / `B. Convert to follow-up questions` (the claim-sources sensor tells them from the assumptions by the literal), the `None.` / `None` sentinels under `## Assumptions & Open Questions` and `## Positions`, the `AGREE:` / `OBJECT:` position prefixes, and the `**Collaborator:** <agent-slug>` first line the engine matches exactly before it accepts a stage. Glossing such a literal when you PRESENT it to the human is fine; what you WRITE into an artifact is the literal itself. Also preserved: the source-register tags `[desc]`, `[scope]`, `[assumption]`, `[Q<n>]`, `[memory:M<n>]` with their literal prefixes (`Initial description:`, `Workflow-selected scope:`); the H2 headings the claim-sources sensor matches verbatim (`## Sources`, `## Assumptions & Open Questions`, `## Assumption Confirmation`, `## Review`) plus any other H2 taken from a stage template, which the `required-sections` sensor matches verbatim whenever a template is supplied (the framework ships none, so a team's `aidlc/spaces/<active-space>/memory/templates/` is what arms that check); the reviewer verdicts `READY` and `NOT-READY`; YAML keys and enum values inside fenced blocks (`units`, `name`, `kind`, `depends_on`, `service | spec | ui | packaging | library`); the field labels, status values, and checkbox states of `aidlc-state.md` and the audit shards; the verbatim initial description decoded from `<record>/project-description.json` (the `**Project**` state field is only its safe single-line preview); stable IDs (`FR1`, `ENT-001`, `BR1.1`); enum and classification values; code and identifiers; file paths; mermaid keywords; and cross-references.
- **Cross-references — link them, don't leave them bare**: A stable ID (`FR1.2`, `NFR3`, `US1.1`, `AC1.1.1`, `ENT-001`, `ADR-001`, `unit-4`, `BR1.1`) stays a preserved literal — never translated or renumbered — but when it appears as a **cross-reference to the artifact that defines it**, wrap that literal in a relative Markdown link to the definition's anchor so a reader can click through: `[FR1.2](./requirements.md#fr1-2)` across files, or `[FR1.2](#fr1-2)` within the same file. **Anchor derivation:** the definition heading carries a portable HTML anchor `<a id="..."></a>` whose value is the ID lower-cased with every non-alphanumeric run replaced by a single hyphen — `FR1.2` → `fr1-2`, `NFR3` → `nfr3`, `ADR-001` → `adr-001`, `ENT-001` → `ent-001` — e.g. `#### <a id="fr1-2"></a>FR1.2: …`. Use `<a id>` rather than a Kramdown `{#fr1-2}` attribute: `<a id>` renders a jump target in CommonMark and on GitHub, whereas `{#…}` does not render on GitHub (it is a Kramdown/Pandoc extension), so the link would be dead there. **Two exceptions, both stay bare:** an ID at its **own point of definition** (the heading that introduces it — the anchor lives there, so it is not a link to itself), and a token that names **no defined artifact yet** (a forward reference to an ID whose file does not exist — it stays bare until the target is authored). ADRs already link the ID literal rather than leaving it bare (the superseding examples in `knowledge/aidlc-architect-agent/adr-template.md` link each `ADR-NNN` to its own file); this adds the portable `<a id>` anchor so same-file references resolve too, and generalizes linking to the other ID families. The link is presentation around the token: the visible ID text is unchanged, and the lower-cased anchor is invisible to the claim-sources / traceability / required-sections sensors — claim-sources reads the visible link text, and the traceability ID regexes are case-sensitive so a lower-cased anchor is not re-matched (an UPPER-cased anchor would be, which is a further reason the derivation rule lower-cases it).

## Corrections

<!-- Self-learning loop appends here. -->
<!-- Use team.md to record team-wide additions and project.md for
     project-specific specialisation. The loader resolves org → team →
     project at session start and retains every applicable rule. -->
