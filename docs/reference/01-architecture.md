# Architecture

> **Source**: Derived from the engine and conductor (`.claude/tools/aidlc-orchestrate.ts` and `.claude/skills/aidlc/SKILL.md`) and surrounding files.

## Overview

AI-DLC uses a hybrid execution model: some stages run inline (the conductor loads the agent persona and executes directly in conversation), while others delegate to subagents via the Claude Code Task tool. Inline stages support user interaction (questions, clarifications, approval). Subagent stages run autonomously and return structured summaries.

```mermaid
graph LR
    subgraph INITIALIZATION["INITIALIZATION (0.1-0.3)"]
        Z1["Workspace Scaffold"]
        Z4["State Init"]
        Z1 -.->|"3 stages"| Z4
    end

    subgraph IDEATION["IDEATION (1.1-1.7)"]
        I1["Intent Capture"]
        I7["Approval & Handoff"]
        I1 -.->|"7 stages"| I7
    end

    subgraph INCEPTION["INCEPTION (2.1-2.9)"]
        N1["Reverse Engineering"]
        N7["Delivery Planning"]
        N1 -.->|"9 stages"| N7
    end

    subgraph CONSTRUCTION["CONSTRUCTION (3.1-3.8)"]
        C1["Functional Design"]
        C7["CI Pipeline"]
        C1 -.->|"6 stages per unit, then 2 once"| C7
    end

    subgraph OPERATION["OPERATION (4.1-4.7)"]
        O1["Deployment Pipeline"]
        O7["Feedback & Optimization"]
        O1 -.->|"7 stages"| O7
    end

    Z4 -->|"auto-proceed"| I1
    I7 -->|"Verification Gate 1"| N1
    N7 -->|"Verification Gate 2"| C1
    C7 -->|"Verification Gate 3"| O1
    O7 -.->|"Feedback Loop"| I1

    style INITIALIZATION fill:#f3e5f5,stroke:#9c27b0,color:#000
    style IDEATION fill:#e8f5e9,stroke:#4caf50,color:#000
    style INCEPTION fill:#e3f2fd,stroke:#2196f3,color:#000
    style CONSTRUCTION fill:#fff3e0,stroke:#ff9800,color:#000
    style OPERATION fill:#fce4ec,stroke:#e91e63,color:#000
```

## Five Layers

**Rules** (the space memory layer, `aidlc/spaces/<active-space>/memory/`, reached through the `rules/aidlc.md` @-import stub) -- the org, team, project and phase rule files: the framework's working-practice, testing, deployment and code-style defaults, the Guard Policy section, and the guardrail sections (`## Forbidden`, `## Mandated`, `## Corrections`). Self-learning: confirmed human corrections are written there as practices.

**Agents** (`agents/*.md`) -- Fifteen flat agent files: 11 domain-expert personas, 3 review-only agents, and the adaptive-workflows composer. Each defines its role, responsibilities, collaboration pattern, tools, and relevant memory focus. Authored core personas carry `disallowedTools: Task`; the packager keeps that native denial where supported and projects the same no-nested-delegation boundary to each harness's tool policy. Kiro agent Markdown omits the unsupported key, while Kiro CLI agent JSON and Kiro IDE `tools:` grants exclude the `subagent` tool from delegates.

**Knowledge** (`knowledge/`) -- Two-tier methodology reference:
- `aidlc-shared/` -- Principles, verification, brownfield safeguards, **audit event taxonomy** (canonical event registry), state template
- `aidlc-<agent>-agent/` -- Per-agent methodology files (architecture patterns, testing strategies, etc.)

**Skills** (`skills/aidlc/`) -- The orchestrator entry point (`SKILL.md`, with its `composer.md` annex read only when a workflow plan is composed), the static/recovery/governance protocol files plus five conditionally loaded reviewer/ensemble/Construction/swarm/learnings modules under `aidlc-common/protocols/`, and 34 stage files across 5 phase directories under `aidlc-common/stages/` (`initialization/`, `ideation/`, `inception/`, `construction/`, `operation/`).

**Hooks** (`hooks/`) -- Framework hooks for audit emission (PostToolUse on Write/Edit), session lifecycle (SessionStart, SessionEnd), state sync (PostToolUse on TaskUpdate), state validation (PreCompact), subagent tracking (SubagentStop), and statusline rendering. All framework files prefixed `aidlc-*.ts`.

## Configuration Layers

> **Audience**: contributors deciding where a new concern (a rule, a piece of methodology, a sensor binding, a domain-knowledge fact) belongs.
> **Source-of-truth status**: this is the routing principle. When code and this section disagree, this section wins; the code is being miscategorised.

Configuration in this repo partitions along **two orthogonal axes**, not one.

### Axis 1 — who authors it?

- **Framework-authored** — ships with the AI-DLC distribution. Same content for every project. Updated when the framework releases. Never edited by users in their own workspaces.
- **Team-authored** — written by humans (or by a stage running in this workspace, then affirmed by humans). Specific to this project. Persists across workflows in this workspace. Editable.

### Axis 2 — when is it consumed?

- **Loaded continuously (harness configuration)** — read at session start; available to every stage in every workflow run in this workspace. Lives under `.claude/`.
- **Per-workflow artefact** — produced by a specific stage as output, read by later stages as input. Lives under the intent's record dir (`aidlc/spaces/<space>/intents/<YYMMDD>-<label>/`, written `<record>/` below). Re-produced on each workflow run.

### The four quadrants

Crossing the two axes gives four quadrants. Three are populated; one is intentionally empty.

|  | Framework-authored | Team-authored |
|---|---|---|
| **Loaded continuously** (harness config) | `.claude/skills/`, `.claude/agents/`, `.claude/knowledge/`, `aidlc/spaces/<active-space>/memory/phases/*.md`, `.claude/scopes/`, `.claude/tools/data/scope-grid.json`, `.claude/tools/data/stage-graph.json` | `aidlc/spaces/<active-space>/memory/org.md` (starts from AI-DLC's suggestions), `aidlc/spaces/<active-space>/memory/team.md`, `aidlc/spaces/<active-space>/memory/project.md` |
| **Per-workflow artefact** | *(empty by design)* | `<record>/aidlc-state.md`, `<record>/audit/*.md` (per-clone shards), `<record>/<phase>/<stage>/*.md`, `.aidlc/worktrees/bolt-<id8>_<slug>/` |

The framework doesn't produce per-workflow artefacts because such outputs would have to ship with the distribution — which makes them framework-authored harness config, not per-workflow output. The empty cell is the routing rule's signature, not a gap.

> **AI-DLC's own files under `.claude/` are replaced by every update; leave them as they are.** `org.md` starts as AI-DLC's suggested defaults and is your organization's from then on: `aidlc update` keeps your changes. You can edit the `phases/*.md` files too, but the convention is to add your practices at `team.md` / `project.md` (the right-hand cell).

### Boundary tests for placing a new concern

When a new concern arrives, two questions resolve where it goes:

1. **Same content for every project, or project-specific?** Framework-authored vs team-authored.
2. **Loaded into agent context every session, or read only by specific stages?** Harness config vs per-workflow artefact.

Worked examples:

- *"We always squash-merge to main"* — project-specific (other teams use rebase) and loaded continuously (the conductor reads it on every Bolt merge). Goes to `aidlc/spaces/<active-space>/memory/team.md`.
- *"ALWAYS use Result<T,E> in service layer; NEVER throw"* — project-specific and loaded continuously (agents read it on every code-gen). Goes to `aidlc/spaces/<active-space>/memory/project.md`.
- *"Trunk-based development is the recommended branching strategy"* — same for every project (framework opinion) and loaded continuously (read at delivery-planning). Goes to `aidlc/spaces/<active-space>/memory/org.md`.
- *"The 5 common branching strategies and their trade-offs"* — same for every project (framework reference) and loaded continuously (aidlc-pipeline-deploy-agent reads when discovering branching strategy). Goes to `.claude/knowledge/aidlc-pipeline-deploy-agent/branching-strategies.md`.
- *"This run's requirements analysis"* — project-specific and per-workflow (each run produces fresh analysis). Goes to `<record>/inception/requirements-analysis/`.
- *"State in the worktree hosting the payments Unit mid-Construction"* — project-specific and per-workflow (regenerated for each swarm-mode Bolt). Goes to that worktree's copy of the record dir, `.aidlc/worktrees/bolt-7c31e9a0_payments/<record>/aidlc-state.md`. The [Bolt identity](../../core/knowledge/aidlc-shared/worktree-info-schema.md#bolt-identity) uses the same intent UUID suffix as Unit claims.

### Sub-categories of harness config (top row)

The top row partitions further by **form of content**:

- **Framework harness mechanics** → frontmatter / JSON. Workflow ordering, stage definitions, artifact production, gate semantics. Read by tools deterministically. Lives in `.claude/skills/`, `.claude/tools/data/`.
- **Framework domain reference** → agent KB prose under `.claude/knowledge/aidlc-<agent>-agent/`. The menu of options for a domain (the 5 branching strategies, the deployment patterns, the testing methodologies). Read by the owning agent when it needs the menu.
- **Organization defaults**: prose at `aidlc/spaces/<active-space>/memory/org.md`. AI-DLC's suggested defaults in the file it starts you with, then whatever your organization sets there. AI-DLC's own rules for its agents are a section of its stage protocol and come with every update.
- **Team practices** → prose at `aidlc/spaces/<active-space>/memory/team.md`. The team's selection — "this is how we work", populated by practices-discovery's affirmation gate. Read by agents at decision points (delivery-planning reads branching strategy; the conductor reads walking-skeleton stance in `SKILL.md`).
- **Project overrides** → prose at `aidlc/spaces/<active-space>/memory/project.md`. Project-specific corrections loaded alongside the team and org defaults — every applicable layer is additive; fields that declare their own resolution use their own resolvers (`tier_cap` gives project precedence over team and org); also populated by practices-discovery's affirmation gate.
- **Guardrails** (`## Forbidden`, `## Mandated`, `## Corrections` sections) — present in `org.md`, `team.md`, and `project.md`. Corrective rules for agents — `ALWAYS X`, `NEVER Y`. Loaded into agent context continuously.

### What not to put in `.claude/` directly

Two cases that look like configuration but aren't:

- **Durable repository analysis outputs.** Reverse-engineering's 9 brownfield artifacts (`code-structure.md`, `architecture.md`, etc.) describe the latest scan for one repository. They live at `aidlc/spaces/<active-space>/codekb/<repo>/`, not in `.claude/` or an intent record. Reverse Engineering re-runs for each applicable workflow and refreshes that shared per-repository knowledge.
- **Run-state.** The `aidlc-state.md` file is per-workflow truth-of-now. It belongs in the intent's record dir, not in `.claude/`. Same for the `audit/` shards.

### Cross-row promotion — the practices-discovery exception

Most stages write to one row. A few stages write to both, with the cross-row write gated by team affirmation. **Practices-discovery (Inception 2.2) is the only stage that does this.** Its outputs are:

- `<record>/inception/practices-discovery/team-practices.md` — per-workflow audit trail (bottom row).
- On affirmation, content is copied to the space memory layer — `aidlc/spaces/<active-space>/memory/team.md` AND `memory/project.md` — team-authored harness config (top-right cell).

The audit-trail copy proves what was affirmed in this run; the space memory copy becomes the team's standing configuration that every future workflow loads.

The pattern (scan → draft → affirm → publish) matches reverse-engineering's structure. The difference is the *consequence*: reverse-engineering's affirmation just means "this scan is accurate"; practices-discovery's affirmation means "the framework can write these words into our standing config and load them on every future workflow."

Without the affirmation gate, the framework would put words in the team's mouth — and worse, those words would persist across workflows. With the gate, the team always wrote it.

This pattern is rare and should be deliberate. Use it only when all three are true:
1. The stage's output is constitutive truth about the team, project, or workspace.
2. That truth should affect every future workflow run, not just this one's downstream stages.
3. The team is willing to author the truth — review and approve at a gate, not just let the framework write it.

If any of the three is false, default to per-workflow-only.

### Cross-references

- [Agent System](05-agent-system.md) — agent file structure (top-left cell mechanics).
- [Knowledge System](10-knowledge-system.md) — `knowledge/` two-tier shape.
- [Stage Definition](15-stage-definition.md) — stage frontmatter spec (the harness mechanics format).
- [Stage Protocol](04-stage-protocol.md) — execution rules per stage.

## Execution Models

**Inline stages** -- The conductor reads the lead agent's flat file (e.g., `agents/aidlc-architect-agent.md`) and knowledge from `knowledge/[agent]/` for persona framing, then executes the stage directly in conversation. This allows real-time user interaction: asking questions, resolving ambiguity, and iterating on artifacts before approval.

Thirty stages use inline execution, including all three Initialization stages (Workspace Scaffold, Workspace Detection, State Init — all run deterministically inside `aidlc-utility intent-create`), all Ideation stages, six Inception stages (Requirements Analysis, Refined Mockups, Domain Design, Units Generation, Contract Design, Delivery Planning), seven Construction stages (Functional Design, NFR Requirements, NFR Design, Infrastructure Design, Code Review, Build and Test, CI Pipeline), and all Operation stages. Note: Build and Test (3.7) runs once after all units are complete, not per-unit.

**Subagent stages** -- The conductor prepares context (prior artifacts, project description, workspace findings) and delegates to a Claude Code Task tool subagent. The subagent executes autonomously and returns a structured summary. This is used for stages that benefit from focused, independent work without user interaction during execution. If a subagent call fails, the conductor retries once with a reduced-context prompt, then offers the user inline execution or skip-and-revisit as fallback options.

Four stages use dispatched execution: Reverse Engineering (2.1, `mode: pipeline` — developer scan then architect synthesis-and-write), Practices Discovery (2.2, `mode: subagent` — pipeline-deploy lead draft, mutually blind quality/developer/devsecops spokes, human interview, lead integration), User Stories (2.4, `mode: mob` — product lead draft plus design/developer/quality contribution rounds), and Code Generation (3.5, focused developer subagent for the build; the plan step before the person's approval runs inline, in the conductor's own context, and the step says so). With collaborators off (every shipped scope except `enterprise`), the first three run their lead agent alone. The complete topology is 30 inline / 2 subagent / 1 pipeline / 1 mob. Workspace Detection (0.2) runs deterministically inside `aidlc-utility intent-create`, not as a subagent.

```mermaid
flowchart LR
    subgraph INLINE["Mode 1: Inline"]
        direction TB
        IN1["Conductor reads\nstage file"]
        IN2["Load agent persona\n+ knowledge"]
        IN3["Execute stage steps\ndirectly in conversation"]
        IN4["User interaction\navailable"]
        IN5["Approval gate\n(AskUserQuestion)"]
        IN1 --> IN2 --> IN3 --> IN4 --> IN5
    end

    subgraph SUBAGENT["Mode 2: Subagent (simple)"]
        direction TB
        SA1["Conductor reads\nstage file"]
        SA2["Prepare context:\nartifacts + persona"]
        SA3["Task tool call\n(subagent_type specified)"]
        SA4["Subagent executes\n(no user interaction)"]
        SA5["Return structured\nsummary to conductor"]
        SA6["Conductor presents\ncompletion + approval"]
        SA1 --> SA2 --> SA3 --> SA4 --> SA5 --> SA6
    end

    subgraph TWOSTEP["Mode 3: Pipeline (2-link RE chain)"]
        direction TB
        TS1["Conductor reads\nRE stage file"]
        TS2["Task: aidlc-developer-agent\ncode scan"]
        TS3["Developer returns\nscan results"]
        TS4["Task: aidlc-architect-agent\nsynthesis"]
        TS5["Architect produces\n9 artifacts"]
        TS6["Conductor presents\ncompletion + approval"]
        TS1 --> TS2 --> TS3 --> TS4 --> TS5 --> TS6
    end

    style INLINE fill:#e8f5e9,stroke:#4caf50,color:#000
    style SUBAGENT fill:#e3f2fd,stroke:#2196f3,color:#000
    style TWOSTEP fill:#fff3e0,stroke:#ff9800,color:#000
```

### Conductor Inline Stage Execution

```mermaid
sequenceDiagram
    participant O as Conductor
    participant S as Stage File
    participant A as Agent Persona
    participant U as User
    participant ST as State File

    O->>S: Load stage file
    O->>A: Load lead agent persona + knowledge
    O->>O: Execute stage steps
    O->>U: Present questions (tri-mode)
    U-->>O: Provide answers
    O->>O: Generate artifacts
    O->>O: Log to the audit shard
    O->>U: Present completion + approval gate
    U-->>O: Approve / Request Changes
    O->>ST: Report approved — engine marks [x] and routes
    O->>O: Advance to next stage
```

### Conductor Subagent Delegation

```mermaid
sequenceDiagram
    participant O as Conductor
    participant T as Task Tool
    participant SA as Subagent
    participant U as User

    O->>O: Read stage file + prepare context
    O->>T: Launch subagent (type + prompt + context)
    T->>SA: Execute autonomously
    SA->>SA: Read files, generate artifacts
    SA-->>T: Return structured summary
    T-->>O: Summary with produced files + decisions
    O->>O: Validate summary, check Issues/Concerns
    O->>U: Present completion + approval gate
    U-->>O: Approve / Request Changes
    O->>O: Report outcome — engine completes and advances
```

## Source vs distribution (one core, many harnesses)

The framework is **authored once and generated per harness** — today Claude
Code, Kiro CLI, Kiro IDE, Codex CLI, Cursor, opencode, and GitHub Copilot, and
any capable CLI you port it to. The
hand-authored source is a harness-neutral `core/` plus a thin `harness/<name>/`
surface per CLI; `bun scripts/package.ts` materializes ignored local
`dist/<harness>/` trees:

```
core/                  # hand-authored, harness-neutral (tools, aidlc-common,
                       #   agents, rules, scopes, sensors, knowledge, hooks,
                       #   5 skills); prose uses the {{HARNESS_DIR}} token
harness/<name>/        # per-CLI surface: manifest.ts + orchestrator skill +
                       #   harness files (+ emit.ts for codex)
scripts/package.ts     # the build: copy core (token→.claude/.kiro/.codex) +
                       #   harness, compile the graph, generate runners, emit;
                       #   writes both channels; `--check` builds twice and compares
scripts/package-sources.ts # content fingerprint of the build's inputs, recorded
                       #   per harness in dist/.package-sources.json; tools that
                       #   read dist/ (the coverage generator) refuse a stale tree
scripts/build-binaries.ts # release-only binary compiler + smoke gate, writing
                       #   per-target executable + runtime/<harness>/ bundles
                       #   under ignored build/binaries/
dist/<harness>/        # GENERATED + ignored: claude/.claude, kiro/.kiro,
                       #   kiro-ide/.kiro, codex/{.codex,.agents},
                       #   opencode/{.aidlc,.opencode}, copilot/{.aidlc,.github} — never hand-edited
```

`core/` `.ts` is byte-copied untransformed; the runtime `harnessDir()` seam
(`core/tools/aidlc-lib.ts`) derives the harness dir from the shipped layout at
execution time — open-set, from the tool's own path rather than a hardcoded
list, so a new harness needs no edit here. Its manifest name and rules-dir
rename ship per-tree in generated `tools/data/harness.json`; runtime path
resolution uses the name to distinguish shared engine directories and
`rulesSubdir()` reads the rename. One set of tool sources runs in every harness. See
[Porting to a New Harness](../harness-engineering/09-porting-to-a-new-harness.md).

`dist/` and `dist-release/` are ignored local projections of the same authored
tree. The source/development channel under `dist/` invokes the generated TypeScript
dispatcher through Bun. The release channel under `dist-release/` routes
hooks, generated commands, adapters, and host trust entries through the
native `aidlc` dispatcher. Native-only root integrations, such as host
trust seeds, are added only to the release projection. Neither root is
committed. `package.ts --check` builds the complete projection set twice in
independent temporary roots and byte-compares those results. CI, tests, binary
builds, and release packaging regenerate before consuming either local root.

### Markdown structure

`markdownBlocks` in `core/tools/aidlc-markdown.ts` is the single Markdown block
interpreter for visibility, containers, link reference definitions, claim
splitting, and confirmation parsing. It is backed by `Bun.markdown`, the
CommonMark/GFM renderer built into Bun and into every native `aidlc` binary, so
no parser is installed or vendored. `Bun.markdown` reports rendered elements,
not source positions, so the adapter inserts a probe word on each line at a
column where it cannot change block structure, keeps only the probes that
leave the rendered HTML byte-identical, and reads where each probe rendered:
its block, containers, and any inline code or raw HTML. Link reference
definitions are located the same way. `visibleMarkdownLines` is a projection of
that structure, not another scanner; its consumer options preserve the
existing raw-source and invisible-boundary contracts. Raw HTML blocks of kinds
1 to 7 never supply Markdown headings, answers, or control tags.

The adapter corrects four `Bun.markdown` deviations (seen in 1.3.14 through
at least 1.4.2) where the renderer would hide a heading or expose code:

- it renders with GFM task lists off, because an empty task item such as
  `- [x]` swallows the next line, even a heading;
- a line that starts a heading, fence or HTML block ends a GFM table, so the
  adapter renders it after an inserted blank line instead of as a table row;
- a fence line outside the quote or list item that opened a fenced block
  starts a new fence, so the adapter ends the container first with an inserted
  HTML comment line;
- a tag indented four or more columns under paragraph text continues the
  paragraph (no HTML block start allows that indentation), so the adapter
  renders that line with a no-break space in place of its last indentation
  column.

Inserted and replaced lines exist only in the adapter's rendering; every
position still indexes the source. A line with no letter or digit outside
markup still carries a probe, every code span carries one, and the probe word
never appears in the source or its rendering, so an entity cannot spell it.
A document whose probes keep changing the rendering is classified within a
fixed number of renders; lines it cannot place stay `unknown`.

Two consumers fail closed where a line is misread or left unplaced. The
summary digest ends the excluded `Assumption Confirmation` section at any line
spelled as a top-level `## Q<n>` (with or without a leading emoji decoration)
or `## Requested Changes Feedback` heading,
even one the adapter reads as raw HTML or code, so a hidden heading can only
widen the confirmed content. The claim-sources sensor reads a nonblank line the
adapter could not place as its own claim.

Markdown behavior follows the Bun that runs the tools: the Bun
embedded in a native release, or the Bun a copy-channel user installs
(`Bun.markdown` needs Bun 1.3.8 or newer; the adapter refuses clearly without
it). The review-authority check (`renderedReviewAuthority`) calls the same
renderer directly and is deliberately a separate code path.

### Projection identity and ownership

Every generated harness directory carries four distinct metadata contracts
under `tools/data/`:

- `harness.json` is runtime configuration: distribution identity, product
  name, next-step text, harness/rules directories, and mutable project choices
  such as plugin selection and the optional `runtime`, `providers`, `trust`,
  and `project` records. Model policy and flags are not kept here: they live in
  `aidlc.settings.json` (the project), `aidlc.settings.local.json` (this
  checkout) and the machine settings file, and a `harness.json` that still
  carries `models` or `flags` is refused with a line saying to remove them and
  run `aidlc config`.
- `agent-tiers.json` is the shipped agent-name to tier map generated from
  `core/agents/*.md` frontmatter. Runtime model policy reads this file instead
  of hardcoding agent rosters.
- `aidlc-stamp.json` is immutable projection identity: schema, framework
  version, distribution, and harness directory.
- `aidlc-projection.json` is the exhaustive install descriptor. It classifies
  every top-level output as a framework-managed directory or a root integration
  with one typed merge policy (`managed-block`, `json-map`, `json-array`,
  `whole-file`, `jsonc-settings`, which edits an editor's JSONC settings
  file key by key: it adds a shipped key only when absent, keeps every other
  key and comment, and is left out of the copy runtime, or `json-entries`,
  which does the same at any depth for a team's JSON file such as
  `opencode.json`: AI-DLC's values and array strings are added when absent and
  followed or removed only while unchanged, its part ships in root-blocks, and
  the copy runtime leaves the file out). A 2.10.0 install
  refuses a release whose descriptor names a policy it does not know, so a
  policy added since (`jsonc-settings`, `json-entries`) is written as
  `whole-file` with the real one in `extendedPolicy`, and every reader puts it back
  (`writtenRootIntegration` and `readRootIntegrations` in
  `core/tools/aidlc-distribution.ts`;
  `tests/unit/t-previous-release-validates-runtime.test.ts` runs 2.10.0's own
  check against every runtime tree). Optional
  integrations and exact legacy hashes are declared
  here; an unclassified top-level entry makes packaging or loading fail.

`aidlc config` validates the stamp and descriptor before planning. It writes a
fifth file, `aidlc-manifest.json`, into the installed harness as the
project-specific baseline: upstream version, per-file hashes, shipped-entry
hashes for Claude settings and Codex tables, root contributions, and the selected
optional-integration mode. Refresh uses that
baseline to update unchanged framework bytes, preserve local modifications,
merge root integrations, and remove retired owned content. Copy-channel hashes
recorded in the native descriptor allow an exact, unmodified legacy copy install
to be adopted; unknown bytes are never inferred as framework-owned. A
project's own files under the harness directory (a team skill, a composed
scope, a plugin sidecar) are staged for the compile but never recorded, and the
manifest marks this with `shippedOnly`. A manifest without the mark may still
record such files, so refresh keeps any recorded file there that the release
does not ship and stops recording it.

### Model policy projection

`aidlc config models` is a section under the existing public `config` command,
not a seventh public command. Policy lives in the shared settings hierarchy,
not in harness metadata:

- machine install root `aidlc.settings.json`
- project-root `aidlc.settings.json`
- project-root `aidlc.settings.local.json`

Layers merge leaf-by-leaf in that order, then environment overrides win. The
local file is personal and gitignored; the project file is team-shared.

```json
{
  "schemaVersion": 1,
  "models": {
    "schemaVersion": 1,
    "preset": "thorough",
    "groups": {
      "reviewing": { "effort": "xhigh" }
    },
    "agents": {
      "architect": {
        "effort": "xhigh",
        "model": { "claude": "provider/raw-id" }
      }
    },
    "profiles": {
      "my-profile": {
        "groups": {
          "reviewing": { "effort": "medium" }
        }
      }
    }
  },
  "flags": {
    "schemaVersion": 1,
    "swarm": true
  }
}
```

The resolver applies per-agent exception, group dial, shipped tier default, then
session inherit. The shipped-default layer calls the shared tier projection
module and the active tier cap resolver; it does not duplicate model tables.
The same surface writers are used at package time and config refresh time for
Claude and Cursor Markdown, Codex TOML, opencode Markdown, and Kiro agent JSON
plus `chat.modelDefaults`.

Refresh passes the resolved settings chain into a pristine staged projection
and rewrites model and flag surfaces before `planManagedFiles` hashes staged
bytes. No policy key is copied into `harness.json`. A later plain
`aidlc config` therefore reapplies the resolved policy, while manual edits to
owned agent surfaces still produce normal refresh conflicts.

Unsupported policy is explicit. The resolver reports harness honesty and
clamps only downward to the nearest vocabulary value. It never writes a key the
selected harness ignores, never validates against a live provider, and never
routes model policy through stage files.

### Runtime, provider, and trust diagnostics

`core/tools/aidlc-config-diagnostics.ts` is the shared implementation for
`aidlc config runtime`, `aidlc config providers`, `aidlc config trust`, and the
matching doctor rows. Each section stores a schema-versioned answer record in
`harness.json`; the runtime loader ignores these optional sibling keys.

The runtime probe derives a login-independent hook PATH (Windows Machine and
User `Path`; macOS `getconf PATH` plus `/etc/paths` and `/etc/paths.d`; Linux
`getconf PATH` plus the `PATH` lines of `/etc/environment`, `ENV_PATH` in
`/etc/login.defs`, and `environment.d`), resolves only the commands required by
the installed hook bytes, and probes the selected harness CLI. The recorded
absolute paths are diagnostic evidence, not rewritten hook commands: host
allowlists and Codex trust hashes bind the bare command prefix. The doctor's
runtime row also reads the project's hook heartbeats: a command found only on
the current shell's PATH passes when those hooks fired in the last ten minutes
(not stale, and with no `session-end` heartbeat newer than the last
`session-start`), since they ran through it.

Provider detection reads local AWS environment, profile, credential, role, and
SSO-cache evidence only. Bedrock region and profile answers are applied to the
staged projection before managed-file hashing. Claude also rewrites the staged
AWS MCP endpoint and metadata to the same region. Codex model and effort keys
remain untouched. OpenCode provider options are written only after the user
accepts the offer. Instruct-only harnesses record acknowledgement rather than
inert provider keys.

Provider actions that cannot be checked offline live in the provider record as
a small pending-action list. Config and doctor derive the human text from the
action ID; the record stores only the ID and pending or done status.

Trust diagnostics read the existing host surfaces. Codex checks the complete
project-specific seed set in the user config, Kiro IDE checks the installed
trusted command entry, Copilot checks the Copilot CLI's `trustedFolders`, and
every harness checks required sibling directories. No trust seed or
permission-rule generator is called by config trust, and it never writes the
Copilot CLI's `config.json`: it points the person at the CLI's own trust
prompt. On Kiro IDE it also reads Kiro's Workflows switch
(`kiroAgent.workflows.enabled`, user settings only), which withholds the
sub-agent tool from chats; `core/tools/aidlc-kiro-ide-workflows.ts` changes that
one JSONC key on the person's answer (`--kiro-workflows`, setup, `config --yes`,
or the once-per-machine chat ask from session start) and keeps the answer in the
install root's `kiro-ide-workflows` marker. A settings file it cannot read as
JSONC is reported as unknown, never as off (trust, setup, doctor), and session
start tells the chat once per error, keeping the file's path and fingerprint in
the `kiro-ide-settings-error-told` marker. It reads Kiro CLI's own Workflows
switch too (`chat.enableWorkflows`), through `kiro-cli settings` in an empty
folder (the transport `aidlc-kiro-session.ts` owns), and sets it the same way on
the person's answer (`--kiro-cli-workflows`, setup, `config --yes`, or the ask a
Kiro CLI chat's session start makes), keeping that answer in the separate
`kiro-cli-workflows` marker. On Windows it also reads Kiro's
default terminal profile (`terminal.integrated.defaultProfile.windows`): in
Command Prompt the agent's AI-DLC commands split the person's words and every
command reports exit code -1, so `core/tools/aidlc-kiro-ide-terminal.ts` sets
it to PowerShell on the same kinds of answer (`--kiro-terminal powershell`) and
keeps it in the `kiro-ide-terminal` marker. In that terminal (TERM_PROGRAM=kiro
and the shell the chat's hook recorded) each tool entry also runs the tool as a
child behind an `AI-DLC reply:` pointer line and keeps the reply under
`aidlc/.aidlc-engine/sessions/replies/` (the agent goes on from that file when the
result stops at the pointer or is cut off after it), and rejoins the
single-quote pair cmd.exe left on the arguments, since the engine writes its
reply straight to fd 1 and Kiro reads the terminal one second after sending the
command. A Kiro terminal whose
shell integration script did not run (its `VSCODE_NONCE` is still set) gets the
same reply file when that terminal is both ends of the command (a hook, a pipe
or a tool reading its child's output never is), and doctor run in that terminal
warns; the chat's hooks run outside the terminal and cannot see it.

Every successful non-dry-run config transaction then runs a cheap post-apply
sweep against the installed bytes. The runtime leg resolves only the binary
needed by actual hook command files on the non-interactive PATH and deliberately
skips the harness CLI version probe. The trust leg reads host trust surfaces,
and the provider leg reads only recorded pending actions. Human and quiet
output name exact section follow-ups while JSON carries the structured
`outstandingActions` array; the exit code remains 0 because the transaction
committed successfully.

Doctor derives its instruction-file row from
`tools/data/aidlc-manifest.json`. Managed-block integrations are checked for one
ordered marker pair and the recorded block hash, while framework-owned
whole-file instruction surfaces are checked against their recorded file hash.
The row distinguishes intact, missing, and locally modified states and selects
the invoking harness in a multi-harness project.

### Flags and project choices

`aidlc config flags` stores a schema-versioned `flags` record in the settings
file its target names: `--project` writes `aidlc.settings.json`, `--local`
writes `aidlc.settings.local.json`, and `--global` writes the machine settings
file. `resolveProjectFlag` provides the common environment-first lookup over
those layers. Existing tools and hooks keep their real environment
variable behavior; only an absent variable falls back to the record. The
orchestrator skills use the same precedence for the conductor-owned swarm
choice.

The flags record contains default scope, swarm, hook debug, sensor timeout, and
the fixed inventory of documented bypass environment names. Scope validation
reads the installed scope frontmatter. Claude's staged settings writer also
updates `AWS_AIDLC_DEFAULT_SCOPE`, because the shipped session environment is
otherwise higher precedence than the record.

`aidlc config project` stores MCP and completion answers in a schema-versioned
`project` record while continuing to store plugin selection in the established
top-level `plugins` array. Installed plugins are discovered from graph, scope,
and plugin sidecar data. A project choice changed while a workflow is open is
done like any refresh, and its output names the open work and the command that
puts the earlier choice back.

Recorded MCP consent feeds the existing root-integration merge mode during the
same transaction and on later plain refreshes for Claude's consent-managed
`.mcp.json`. MCP diagnostics classify host surfaces instead of assuming the
Claude layout: Kiro's settings file is always shipped, so `defaults` verifies
its presence and `none` is instruct-only; a harness with no current MCP file
records the answer without an unfixable drift. Completion answers produce an
exact native or copy-channel instruction; config never writes a shell profile
or another machine-scoped file.

During refresh, the three records are merged into the pristine staged
`harness.json`. The provider writer then updates staged host files before
`planManagedFiles` hashes them. A plain later `aidlc config` therefore reapplies
recorded provider answers, while reset returns to the unchanged shipped
fallback bytes.

### Dispatcher route policy

`core/tools/aidlc.ts` is both channels' route registry and the compiled binary's
entry point. Each route declares project requirements, output modes, network
policy, mutation scope, visibility, and one of three pin policies:

- `active` runs the currently active binary for machine lifecycle and
  management commands.
- `inspect` also stays on the active binary so `doctor`, `init`, and `use` can
  diagnose or repair a broken project pin.
- `pinned` is the project engine path. A valid `.aidlc-version` causes one
  re-exec into that retained version before project data is loaded; an absent or
  incomplete retained version fails closed with the install command.

The dispatcher passes the resolved route policy to delegates in `AIDLC_ROUTE_*`
variables. Release acquisition and the transaction engine enforce the network
and mutation boundaries, while a per-session fingerprint cache avoids repeating
a full retained-version inspection without weakening pin validation.

A route's `all` usage forms are also the one source for the options a public
command accepts. `routeOptions` reads them, adds the launcher globals the
route's own `outputModes` and `networkPolicy` admit, and both `aidlc <command>
--help` and the shell-completion generator render that result, so help and
completions cannot describe different flags. A flag reachable that way needs a
one-line meaning in `FLAG_SUMMARIES`, or a per-command one in
`COMMAND_FLAG_SUMMARIES` where the meaning differs by command, and a flag
either public parser accepts (`PUBLIC_LIFECYCLE_GRAMMARS` for the lifecycle
commands, `SIMPLE_PUBLIC_GRAMMARS` for doctor and version) needs a usage form;
`tests/unit/t230-dispatcher-routes.test.ts` fails on either gap, which is what
keeps a newly added option out of shipping undocumented.

### Shared transaction engine

Install-mechanism mutations use `core/tools/aidlc-transaction.ts`. A plan is a
set of non-overlapping, root-relative `write`, `copy`, `tree`, `remove`, or
`symlink` operations with expected destination state; copied sources also carry
a content hash. The engine rejects path escapes, symlink traversal, special
files, filesystem-boundary crossings, source drift, and overlapping targets
before mutation, then repeats validation while holding its root lock.

Candidates are staged and fsynced before live writes, current targets are
snapshotted, and commits use rename boundaries. Candidate and committed
validators let callers prove domain invariants; any staging, commit, validation,
or audit failure restores committed paths in reverse order. A failed rollback
preserves recovery evidence, and the next transaction quarantines abandoned
staging rather than deleting it. Project init/refresh, machine lifecycle,
project pins, plugin selection, and plugin sync all build plans for this engine.

The root lock is one owner-stamped directory, `.aidlc-transaction.lock`, made
by `mkdir` (exclusive on every storage) and stamped with `owner.json` (`'wx'`,
then `fsync`); a live file lock an older release took by hard link at the same
path still blocks it. The receipt-managed `withAuditLock` helper supplies a
dedicated local gate in the temporary directory, keyed by canonical root, around
transaction execution, including acquisition, stale-owner recovery, and
ownership-checked release. Recovery (`clearStaleLock`) treats an owner as gone
when its PID is dead or now runs a later process: the stamp records the holder's
process generation (the OS start record the gate's reaper also compares), and a
lock from a release that recorded none is judged by whether the live process
started more than 2 s after the lock was written. Each recovery prints one line
on stderr. The stamp also records a host identity (platform, hostname, boot), a
machine identity (platform, hostname) and the boot: a stamp from this machine
under another boot is cleared, since its holder stopped with that boot; one
from another machine, or one with no machine (an older release's) under another
host identity, is retained with a `TransactionLockStateError` that names the
folder to delete once nothing runs there. A stamp that never finished (no owner
file, an empty one, or one that does not parse) reads as busy
(`TransactionBusyError`) until the folder is past the workflow locks' unstamped
grace (5 s by default), and is then cleared; a stamp that parses but names no
valid owner is retained as unreadable. A live owner, and a lock taken again
between a dead owner's clearing and this command's `mkdir`, read as busy;
update's version reservation and plugin sync retry on that class.

The gate serializes commands that share a local temporary directory; the
project lock alone keeps apart commands with different temporary directories,
WSL and Windows on one folder, and computers sharing a folder, because a foreign
stamp is never cleared. Commands on one computer must share its PID namespace.
It provides no distributed locking between independent mounts that do not
share one view of the folder. The data contract is unchanged: workflow append
and descriptor identity must remain coherent, and transaction publication still
depends on atomic file replacement and directory rename supplied by the
filesystem. No copy-and-delete rename fallback is added. A commit rename the
storage does not support (`ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`) fails as a
`TransactionFilesystemError` naming the operation, after rollback.

No engine code makes a hard link (`tests/unit/t-no-hard-links-lint.test.ts`).
Where a name must not be replaced, `installWithoutReplacing` (aidlc-locks.ts)
claims it with an exclusive create and renames the whole bytes over that claim
through `replaceAtomically`'s Windows retry; a name taken meanwhile fails with
`EEXIST`. The document copy and workspace sync's generated files use it, the
first active-space cursor is one exclusive write, and a space switch renames
its cursor into place.

`assertTransactionFilesystem` probes exclusive creation, regular-file `fsync`,
mutable append/readback and descriptor identity, file/directory rename, Unix
`chmod`, and transaction and runtime workflow locking. The first-run wizard
invokes it before its first question, and transactions do not repeat it;
unsupported directory `fsync` is tolerated. Successful probes cannot establish
crash durability or rename atomicity, nor certify a driver through simulated
failures. Mountpoint's
missing directory rename/mutable-file support and s3fs's non-atomic rename
remain outside the full transaction contract. See the [storage compatibility matrix](../guide/18-install-and-lifecycle.md#transactions-and-recovery).

### Release assembly and provenance

`scripts/build-binaries.ts` regenerates projections, compiles the dispatcher
from `dist-release/claude/.claude/tools/aidlc.ts` (with `--splitting`, so a start
parses only the parts of the engine its command loads), stages every native runtime beside
each target artifact for smoke gates, and writes one
`build-results-<target>.json`. A host-runnable artifact is `VERIFIED` only after
the complete native/final-layout gate set; a cross artifact is explicitly
`UNVERIFIED` with `inspection-only` evidence.

The executable carries the core hooks itself (`CORE_HOOKS` in
`core/tools/aidlc-core-hooks.ts`), so a hook shares the engine modules already loaded. It
still reads its data from the harness tree in `runtime/`, and keeps that tree
closed to a tool call (`withBuiltInHookRoot`). The
adapters, the statusline and `record-human-turn` are read from `runtime/`. A hook
whose file is missing there is still reported as not available.

`scripts/package-release.ts` first regenerates the local projections, runs the
two-build package determinism guard, validates those records (and the complete
seven-target matrix in release mode), archives each `dist/<harness>/` into the
out-of-band Bun-shaped `aidlc-copy-runtime-X.Y.Z.tar.gz` and each
`dist-release/<harness>/` into the manifest-listed native
`aidlc-runtime-X.Y.Z.tar.gz`, and emits the flat `version.json` plus
`checksums.txt`, both installers, and binaries. The staging job re-verifies and
uploads that candidate without signing. Unix and Windows lifecycle jobs verify
its checksums and test it. The `update-from-previous` job, on Linux, macOS and
Windows, installs the last stable release with its own installer, sets up a
project for every harness with the person's work waiting at a gate, runs
`aidlc update` to the candidate, and checks that each project's hooks,
`aidlc config --yes` refresh and doctor still work, and that the person picks
their work up at that gate with nothing asked again. Its copy leg does the same
for projects copied from the last release's copy runtime, which refresh with
their own `config --from`. A stable release does not publish when it fails; a preview publishes with a
warning in its notes. `publish` downloads the same candidate, re-verifies
it, attests it, adds the exported `aidlc-release.intoto.jsonl` bundle, validates
the complete inventory, and uploads one `attested-release` workflow artifact.
`release` rechecks the tag and checksums, creates the GitHub Release in this
repository with `GITHUB_TOKEN`, and verifies the uploaded asset inventory. The
bundle is a separate trust channel and is intentionally absent from
`version.json` and `checksums.txt`. This pipeline does not implement the
deferred npm channel. See
[Supply-Chain Security](19-supply-chain-security.md).

## Directory Structure

The source-generated Claude projection (`dist/claude/.claude/`, materialized
from `core/` + `harness/claude/`; the release archive carries the native form
under `runtime/claude/.claude/`):

```
dist/claude/.claude/
+-- CLAUDE.md
+-- settings.json
+-- hooks/
|   +-- aidlc-continue-workflow.ts
|   +-- aidlc-deliver-stage-rules.ts
|   +-- aidlc-fold-usage.ts
|   +-- aidlc-log-subagent.ts
|   +-- aidlc-plan-approval-guard.ts
|   +-- aidlc-rebuild-stage-graph.ts
|   +-- aidlc-record-human-turn.ts
|   +-- aidlc-review-freeze.ts
|   +-- aidlc-reviewer-scope.ts
|   +-- aidlc-run-sensors.ts
|   +-- aidlc-session-end.ts
|   +-- aidlc-session-start.ts
|   +-- aidlc-state-transition-guard.ts
|   +-- aidlc-statusline.ts
|   +-- aidlc-sync-workflow-state.ts
|   +-- aidlc-validate-state.ts
|   +-- aidlc-write-audit-log.ts
|   +-- review-freeze-command.ts, runtime-integrity.ts   # helpers the hooks import
+-- rules/
|   +-- aidlc.md                  # @-import stub -> ../../aidlc/.aidlc-engine/active-memory/ (the engine's git-ignored copy of the active space's memory)
+-- agents/
|   +-- aidlc-product-agent.md
|   +-- aidlc-design-agent.md
|   +-- aidlc-delivery-agent.md
|   +-- aidlc-architect-agent.md
|   +-- aidlc-aws-platform-agent.md
|   +-- aidlc-compliance-agent.md
|   +-- aidlc-devsecops-agent.md
|   +-- aidlc-developer-agent.md
|   +-- aidlc-quality-agent.md
|   +-- aidlc-pipeline-deploy-agent.md
|   +-- aidlc-operations-agent.md
+-- knowledge/
|   +-- aidlc-shared/
|   |   +-- adding-a-repo.md
|   |   +-- ai-dlc-principles.md
|   |   +-- verification.md
|   |   +-- brownfield.md
|   |   +-- audit-format.md
|   |   +-- state-template.md
|   |   +-- knowledge-readme-template.md
|   +-- aidlc-product-agent/
|   |   +-- requirements-guide.md
|   |   +-- product-guide.md
|   |   +-- functional-design-guide.md
|   |   +-- requirements-elicitation.md
|   |   +-- prioritization-frameworks.md
|   |   +-- user-story-patterns.md
|   |   +-- market-research-methods.md
|   |   +-- corner-checklist.md
|   +-- aidlc-architect-agent/
|   |   +-- architecture-guide.md
|   |   +-- nfr-design-guide.md
|   |   +-- ddd-patterns.md
|   |   +-- architecture-patterns.md
|   |   +-- nfr-design-patterns.md
|   |   +-- adr-template.md
|   +-- aidlc-developer-agent/
|   |   +-- code-analysis-guide.md
|   |   +-- code-generation-guide.md
|   |   +-- code-generation-patterns.md
|   |   +-- api-design-guide.md
|   |   +-- data-modelling-patterns.md
|   |   +-- re-artifacts.md
|   +-- [... 8 more agent knowledge dirs]
+-- skills/
|   +-- aidlc/
|   |   +-- SKILL.md
|   |   +-- composer.md
|   |   +-- question-rendering.md
|   +-- [... runner and session skills]
+-- aidlc-common/
    +-- conductor.md
    +-- protocols/
    |   +-- stage-definition.md
    |   +-- stage-protocol.md
    |   +-- stage-protocol-recovery.md
    |   +-- stage-protocol-governance.md
    |   +-- stage-protocol-reviewer.md
    |   +-- stage-protocol-reviewer-unit.md
    |   +-- stage-protocol-reviewer-repair.md
    |   +-- stage-protocol-ensemble.md
    |   +-- stage-protocol-collaborators.md
    |   +-- stage-protocol-construction.md
    |   +-- stage-protocol-units.md
    |   +-- stage-protocol-checkpoint.md
    |   +-- stage-protocol-loopback.md
    |   +-- stage-protocol-wave.md
    |   +-- stage-protocol-swarm.md
    |   +-- stage-protocol-learnings.md
    |   +-- stage-protocol-summary.md
    |   +-- stage-protocol-sensors.md
    +-- stages/
        +-- initialization/
        |   +-- workspace-scaffold.md
        |   +-- workspace-detection.md
        |   +-- state-init.md
        +-- ideation/
        |   +-- intent-capture.md
        |   +-- market-research.md
        |   +-- feasibility.md
        |   +-- scope-definition.md
        |   +-- team-formation.md
        |   +-- rough-mockups.md
        |   +-- approval-handoff.md
        +-- inception/
        |   +-- reverse-engineering.md
        |   +-- practices-discovery.md
        |   +-- requirements-analysis.md
        |   +-- user-stories.md
        |   +-- refined-mockups.md
        |   +-- domain-design.md
        |   +-- units-generation.md
        |   +-- contract-design.md
        |   +-- delivery-planning.md
        +-- construction/
        |   +-- functional-design.md
        |   +-- nfr-requirements.md
        |   +-- nfr-design.md
        |   +-- infrastructure-design.md
        |   +-- code-generation.md
        |   +-- build-and-test.md
        |   +-- ci-pipeline.md
        +-- operation/
            +-- deployment-pipeline.md
            +-- environment-provisioning.md
            +-- deployment-execution.md
            +-- observability-setup.md
            +-- incident-response.md
            +-- performance-validation.md
            +-- feedback-optimization.md
```

### The workspace: spaces and intents

The tree above is the **engine** — harness-specific, never browsed by the user.
Everything the engine *reads and writes at runtime* lives in a separate, neutral
`aidlc/` directory at the project root, organized as a two-level container:
**space → intent**. (For the end-user orientation, see the User Guide's
[Spaces and Intents](../guide/03-spaces-and-intents.md); this section is the
data model the engine resolves against.)

```
aidlc/                                    # neutral, harness-independent, committed to git
+-- active-space                          # cursor: active space name (gitignored, per-user)
+-- spaces/
    +-- default/                          # one space per team; "default" is auto-resolved
        +-- memory/                        # the method — org.md/team.md/project.md, phases/, templates/
        +-- knowledge/                     # space-level domain knowledge (free-form)
        +-- codekb/<repo>/                 # per-repo code knowledge base
        +-- intents/
            +-- active-intent              # cursor: active intent record dir (gitignored, per-user)
            +-- intents.json               # the registry: [{ uuid, slug, dirName, scope, repos, status }]
            +-- <YYMMDD>-<label>/          # one record dir per intent (date-prefixed, short kebab label; UUIDv7 carries identity in intents.json)
                +-- aidlc-state.md          # per-intent workflow state
                +-- audit/<host>-<clone>.md # per-clone audit shards (glob-and-merge by timestamp)
                +-- <phase>/<stage>/*.md    # artifacts + the per-stage memory.md diary (a Unit's: construction/<unit>/<stage>/)
```

**Resolution.** Workflow identity is resolved at one library chokepoint with
precedence `in-process sessionId > AIDLC_SESSION_OVERRIDE > the chat the host
names in the agent's shell (CODEX_THREAD_ID; CLAUDE_CODE_SESSION_ID while its
CLAUDE_PID process is alive, or, in a command Claude Code's Linux sandbox marks
with SANDBOX_RUNTIME=1, while that process cannot be found but Claude Code's
sessions/<pid>.json record of that chat is there; KIRO_SESSION_ID) > PID ancestry > none`. Hook payload identity uses the in-process option and is authoritative.
When the host or a hook payload names the chat, the process ancestry is not walked at all: its answer could not
change the result.
Whatever id that yields passes through `resolveChat` before a binding is read: a
helper's id maps to its root chat through the `<id>.helper-of` record the adapter
wrote (Codex agents and review threads, Kiro CLI delegations, Copilot subagents),
and a chat with no binding is bound at first contact by the rule SessionStart
applies to a new chat (`classifyFirstContact`), so a chat the engine first meets
in a command stays on the work it selected then. Only a process with no session
identity at all reads the shared cursors directly.
An invalid environment value is ignored. A valid environment override that
differs from ancestry throws a typed refusal before a binding or workflow record
path is derived. Explicit selectors and the resulting machine-local session
binding then precede the two shared per-user cursors:

- **Space** - precedence `explicit arg > session binding > aidlc/active-space
  cursor > "default"`
  (`DEFAULT_SPACE` and the resolver `activeSpace()` in
  `core/tools/aidlc-locks.ts`). `listSpaces()` always reports `default` even
  with nothing on disk (`core/tools/aidlc-record-core.ts`).
- **Intent** - precedence `explicit arg > session binding >
  aidlc/spaces/<space>/intents/active-intent cursor (if it names a real record
  holding aidlc-state.md) > lone-intent > null`. A `null` intent
  means "no record yet" - the signal the orchestrator uses to auto-creation the
  first intent. A worktree with no cursor of its own reads the main checkout's,
  except a swarm Unit's worktree: it reads the work its worktree metadata names,
  so another chat moving or removing the main checkout's cursor does not move
  the Unit (a worktree without the records falls back to its validated creation
  record, `delegatedWorktreeIntent`), and its plan checks against the parent's
  record read that same work.

**Participation.** Resolution names a record; it does not decide whether this
conversation may write into or be held by it. `workflowParticipation()` does, from
machine-local evidence only: a binding whose `source` records a choice (`create`,
`migration`, `switch`, `space-switch-cursor`, `cursor`, `cursor-followed`, `stamp`), or the `active-intent`
cursor naming the record; and, re-checked on every call rather than trusted as a
stored source, a validated delegated worktree, this worktree's own metadata
(checked against the creating repository's git common dir) and a Unit claimed on
this machine for that intent. A creation seen only in a command's output counts
as `create` when intent create's one-shot receipt in the record's gitignored
engine dir is present. On resume, a session with no binding follows its own UUID
stamp and binds that record as `stamp`: only a joined session is stamped, since
writers that bind without a choice (`observed-create`, `space-switch-lone`) clear
the stamp. A lone committed record and an unsourced binding whose cursor names
another record are not evidence, so a plain
`git worktree` without AI-DLC worktree metadata selects its intent explicitly. Hooks classify once
per call, with the payload session pinned so their writes use the same selection;
a conversation outside the selected workflow writes nothing into it and is not held
by its gates, while runtime integrity, direct lifecycle-command refusals and the
claimed-checkout write bound still apply. The engine treats such a conversation as
having no active intent (`next` asks which intent to work on; `continue`, `report`
and `park` refuse with a step for the agent: list the work, select the one the request is for, run the
same command again). A chat that SessionStart (or its first command) put on the
work the cursor named is `cursor-followed` on the harnesses in `CHAT_NAMING_HOSTS`
(Claude Code, Codex, Kiro CLI (V2), opencode, by harness id): it takes
part in that work as any chat there does, but the gates stand aside for it
(`hookOutsideGate`, `chatAwaitsFirstStep`) until its first AI-DLC step there
(`next`, `continue`, `report` or `park` other than a read-only probe, what it
records through `aidlc-log.ts` other than reading answers, a Unit checkpoint
decision, or a setting it changes), which rewrites the source as
`cursor` (`chatTookStep`); a worktree of this checkout or a Unit claimed here holds
it from the start. Its developer dispatch meets the plan as any chat on the work
does. On Cursor, Copilot and Kiro (Kiro IDE, and Kiro CLI on `kiro-cli --v3`, which runs that tree)
first contact records `cursor`, also when a Kiro command names its chat in
`KIRO_SESSION_ID`: the set is read by harness id, not by what the command
names. So the gates hold the chat from the start. When participation
cannot be decided because a sibling-only
worktree's delegated metadata is malformed or stale, no workflow is selected: hooks
write nothing, the reviewer read scope fails open, gates do not stand aside so
Plan Approval refuses mutations, and the engine refuses with the file to repair
(`.aidlc/worktree-meta.json`) or the parent checkout to work from.

Session bindings live at
`aidlc/.aidlc-engine/sessions/<safe-session-id>.binding.json`. Spawned tools discover
their session through the nearest live entry in
`aidlc/.aidlc-engine/sessions/pids/<pid>`. Both stores are gitignored and best-effort;
the cursors remain the write-through fallback. The engine passes its resolved
identity to child tools through `AIDLC_SESSION_OVERRIDE`, which is also the
headless automation seam when set on the harness process.

The entries have one writer, `writeSessionPidAncestry`: SessionStart calls it,
and on Cursor and Copilot so does the hook before each of the agent's shell
commands, for the chat that command belongs to, unless the nearest entry
already names that chat (`writeChatUnlessNamed` in `aidlc-record-core.ts`), so a window with one chat gets no
write there. Each write retires each visited PID's previous session with a record whose
`sessionId` is null until its identity is verified. POSIX writes that barrier
before lookup. Windows first checks the parent edge: a verified newer or
equal-time parent is rejected without changing its PID record, including during
GC. If inspection is unavailable, Windows still retires the known parent slot
and stops; it does not publish an unverified session. A failed or timed-out
refresh therefore
cannot restore the previous session when process inspection recovers; explicit
payload identity, environment identity, and the shared-cursor fallback still
apply. A later successful write replaces the null record.

Beside an entry, `aidlc/.aidlc-engine/sessions/pids/<pid>.release-check` records that a
pinned project's release passed its whole-release check in that session
process for that chat (the release, the project's harness and the resolved
executable). The pinned dispatch writes it after a full check and, while the
live entry names the same chat with the same known start time, later calls
leave out only the hashing. An entry with no start time never counts. GC
removes a `.release-check` with its stale entry, and the dispatch's own write
sweeps any whose entry is gone.

The Codex adapter additionally pins its validated payload identity into every
POSIX Bash command and core-hook child, so sandboxed macOS does not depend on
`ps` ancestry. Windows x64/arm64 ancestry uses a stable `OpenProcess` handle for
`NtQueryInformationProcess(ProcessBasicInformation)`, `GetProcessTimes`, and
zero-time process-object liveness checks. The native 48-byte structure's returned
length and PID are validated; process handles are closed on every path.
Creation times stay lossless in PID receipts. Each parent must predate its child,
so a recycled parent PID cannot join the walk to a newer process. Receipts
without a verified Windows creation time do not establish session ownership.
Lookup failure, an ambiguous parent edge, or exhaustion of the
2-second / 64-ancestor limit yields no ancestry session; null barriers and the
negative cache retain their existing behavior. Linux reads `/proc` for each hop; macOS
reads the whole process table (pid, parent, `lstart`) with one `ps` call per walk and
every hop from it, and the recorded start times
are the strings a per-pid lookup prints. One process reuses that table for up to a
second (the negative cache's window); a write of the entries clears it. The limit
is the same on every OS and only bounds a walk that cannot finish (a `ps` that
never answers): a walk ends as soon as it has its answer, a few milliseconds on
an idle machine, and on a busy one it finishes instead of losing the chat.

Multiple Kiro IDE chats
and opencode sessions can still share one process; process ancestry cannot
distinguish those conversations. The chats of one Cursor or VS Code window share
one too, and are told apart by the write above while one chat's agent runs
commands at a time. AI-DLC's opencode plugin gives each shell
command its chat as `AIDLC_SESSION_OVERRIDE` (opencode's `shell.env` hook), and
forwards a file write's audit and sensors and the to-do list sync with the chat's
session id. Spawned tools with unavailable or ambiguous
ancestry use shared-cursor behavior unless a payload-bearing hook or the harness
process supplies `AIDLC_SESSION_OVERRIDE`.

Project-aware path helpers resolve through the same selection ladder: an
explicit selector, then the session binding, then the shared cursor as the
final fallback. Helpers that receive a resolved `intent:null` retain its
selected space when choosing the bare space root. Switching spaces with
`/aidlc space <name>` also
writes the switched space's `memory/` files into `aidlc/.aidlc-engine/active-memory/`,
the git-ignored copy every harness-native rule include reads (the Claude
`@`-import stub described above, Kiro CLI resources, Cursor rules, opencode's
`instructions` glob, and Copilot's `AGENTS.md` `@`-imports; Kiro IDE's steering
file carries the text itself, and Codex has no include: the engine hands each
step its rules). No tracked file changes, so a committed tree never churns and
teammates keep their own space. SessionStart writes the copy for the resolved
session space, but the copy remains one checkout-global surface: workflow
selection is session-bound across spaces, while simultaneous multi-space
ambient method delivery can still race.

**Committed vs gitignored.** `aidlc/` is checked in so a team shares its work.
The split (`harness/claude/dot-gitignore`): the two cursors
(`active-space`, `active-intent`), per-clone runtime in `aidlc/.aidlc-engine/`
(its `clone-id`, `sessions/` and `units/`, the engine's copy of the active
space's method in `active-memory/`, and `setup-writes.json`, what config or a
copy install's session start wrote to the files it shares with the team, kept
out of git by the folder's own
`.gitignore`), and derived state (`runtime-graph.json`, `.aidlc-*` under a
record) are **gitignored**; the method (`memory/**`), knowledge (`knowledge/**`,
`codekb/**`), the `intents.json` registry, each record's `aidlc-state.md`, the
`audit/` shards, and artifacts are **committed**. Audit is committed as per-clone
shards (`audit/<host>-<clone>.md`) precisely so git never has to merge concurrent
appends — there is intentionally no `merge=union` attribute.
Both name parts come from `aidlc/.aidlc-engine/clone-id` (the token, and the host recorded
when it was minted), so a clone keeps one shard when the machine's name changes
or the folder is copied to another machine. Shard files that start with the same
first row are copies of one file (a sync tool's conflict copy, a hand copy);
readers read the rows they share once (`copiedAuditBlocks` in
`core/tools/aidlc-record-core.ts`).

## Who can write the shared records

A team shares its work through git. What AI-DLC keeps about the work (the
approvals, the settings, the list of repositories, the plugins that are on) is
committed in the workspace's repository, under `aidlc/`, in the harness folder
and at the workspace's root, and the plan and each Unit's claim (who took it,
and the work they sent) are pushed as refs of their own. AI-DLC believes what
it reads there: it checks what it reads for the right shape (a name is a plain
name, and a path the plan gives for an input stays inside the piece of work's
folder; a path in the repo list is not held to the workspace, since a team may
keep a repository beside it or anywhere else on the computer) and, where it
can, against the files it names,
but never for who wrote it. It adds no signature of its own (the person's own
git signing, where they set it up, applies to the commits it makes), and none
of the checks below looks for one. So whoever can push to a shared repository
can write the records it holds, and AI-DLC reads them as the team's: who may
push is what protects them.

The records the checks below read:

| Record | Where it is | Written in a normal run by | Read and believed by |
| --- | --- | --- | --- |
| The plan | `refs/aidlc/plans/<id8>` in the plan's repository, or the branch `aidlc/plans/<id8>-<label>` | the lead's computer | AI-DLC when a teammate takes a Unit: it copies the plan's inputs (what the Unit is built from), the lead's approvals of them, the stages already done and the settings (among them Guard Policy, Plan Approval and the other ceremony switches, Depth, Test Strategy, Review Override); and AI-DLC each time it checks where a Unit stands: it reads from the plan what the lead decided about it (merged, signed off, done, turned down, an answer to a proposed change, a changed input) |
| A Unit's claim | `refs/aidlc/claims/<id8>/<unit>` in the Unit's repository, or the branch `aidlc/claims/<id8>/<unit>`; the branch `claim/<id8>/<unit>` for work begun on the workspace's own repository before teams took Units their own way | the computer of whoever takes the Unit, when they take it and as their work goes on | the board (who holds the Unit) and the check that the Unit's work is merged (the pushed work the claim names) |
| Audit shards | `aidlc/spaces/<space>/intents/<record>/audit/` and `aidlc/spaces/<space>/intents/audit/` | each clone of the repository, in a shard of its own | every check that looks for a gate approval or a Plan Approval, which counts from any shard, whichever computer wrote it (one kind of Plan Approval does not: see below) |
| State files | each piece of work's `aidlc-state.md`, the `intents.json` list of the work in a space, and a Unit build's `aidlc-intent.json` | AI-DLC on each computer | every step, which takes the settings it finds there (Guard Policy, the ceremony switches, Lead Sign-off) as they are |
| The repo list | `aidlc/repos.json`, or `repos.json` at the root | `/aidlc intent add-repo`, `aidlc system workspace-sync --write-manifest`, or the team by hand | `aidlc system workspace-sync` and `/aidlc intent add-repo`, which clone each repository from the address it lists into the folder it names, but never into a folder whose name starts with a dot or at a place that is not on this computer (a person's own `aidlc/repos.local.json` can put their copy there) |
| The project settings file | `aidlc.settings.json` at the root of the workspace | `aidlc config` at first setup (the model preset), `aidlc config models` and `aidlc config flags` with `--project`, or the team by hand | AI-DLC on every computer: the agents' models and efforts where the tool lets AI-DLC set them, the default scope, and each check the file switches off (among them plan approval, review freeze and human presence), which stays off for everyone who pulls it while any settings file lists its switch: a person's own file can add switches but never turns one back on, and only a tool started with that switch's own variable set otherwise keeps the check on |
| The plugin selection | `plugins` in `<harness-dir>/tools/data/harness.json`, and the `plugin-compose-<key>.json` and `plugin-held-<key>.json` files beside it, in the harness folder the team commits | `aidlc engine plugin select`, `aidlc config project --plugins`, and AI-DLC as it composes a plugin into the project (`aidlc engine plugin sync`, or at a session start) | AI-DLC, which runs the stages and scopes of the plugins they name; and `aidlc engine plugin list`, `sync` and doctor |
| A plugin's rules and templates | `aidlc/plugin-rules/<key>.json` and `aidlc/plugin-templates/<key>.json` | AI-DLC, when it adds a plugin's rules and templates to each space's `memory/` | AI-DLC each time it adds or takes out a plugin's rules and templates: the rules file says which rule file holds the plugin's section, and the templates file says which template files are still the plugin's own, by their hash, so AI-DLC updates them, and removes them when the plugin is turned off ([Plugin Mechanism](18-plugin-mechanism.md#7-methodrules-agents-knowledge-scopes-and-activation)) |

### What each check believes

- **Gate and plan approvals.** A gate approval or a Plan Approval recorded in
  any shard counts on every computer, for the same plan, the same files and the
  same run of the stage, so a fresh clone does not ask again what was approved
  on another; a changed plan or a redo still asks
  ([Authority invariants](12-state-machine.md#authority-invariants)), and so
  does a plan the person asked to have built anyway (its row records
  `Override`), which counts only in the copy of the project where they asked.
  Any other approval that arrives in a commit counts the same as one given on
  this computer.
- **The lead's decisions on the plan.** A teammate's computer believes the
  plan as it was pushed: its inputs, approvals and settings become the ones the
  teammate builds with (except that a setting the teammate chose for their next
  work goes over the plan's, a lead's autonomous Construction is taken as
  gated, and a strict Guard Policy kept in the team's own memory wins), and
  what it says the lead decided about each Unit counts as the lead's decision.
  The lead's own computer sets aside a change to the plan that it did not make
  until the lead answers **Keep it** or **Take it out**, and until then takes
  the lead's decisions from the plan as it was before that change. A lead's
  computer that has never written to the plan, such as a new clone, carries on
  from the plan as it stands and says once who last changed it. Where AI-DLC
  names who changed the plan, the name is the author on the git commit, which
  whoever makes the commit chooses: it is the name on the change, not proof of
  who made it.

    When a teammate takes a Unit, AI-DLC also says who last changed the plan
    and when, and which checks the plan turns off that the teammate's own
    defaults would keep; when an input the Unit is built from changes later, it
    says who changed it in the plan, where the plan's history in the workspace
    shows who.
- **The check command.** The command a Unit's checks run
  (`Construction Verification Command` in `aidlc-state.md`, a shell command run
  on the computer that runs the checks) runs only with the person's approval. A
  command the person has not approved in this copy of the project (one approved
  in a teammate's clone, on another of their computers or in another checkout,
  or one that arrived in a commit) is shown and asked about once before it
  first runs in this copy; after the person's yes it is not asked about again
  here. An unattended run (`AIDLC_UNATTENDED=1`) has nobody to ask and uses the
  approval that came with the project.
- **When a Unit counts as done.** With Lead Sign-off off, the default, a Unit
  counts as done as soon as AI-DLC takes it as merged: git finds the work its
  claim names, or the pull request the lead named for it, in the branch the
  team merges into (the integration branch), or the plan says the lead counted
  it merged or done, and then git is not checked. With Lead Sign-off on, a
  merge alone is not enough: the plan must also record the lead's sign-off, or
  say the Unit is done.

### What a team can do

- **Limit push access.** Anyone who can push to a repository can write its
  records: a Unit's claim, what the plan says the lead decided (a Unit merged
  or signed off), an approval, a setting. A team that does not trust everyone
  with push access should limit it.
- **Review the records in pull requests.** The audit shards, the
  `intents.json` list, each Unit build's `aidlc-intent.json` and each piece of
  work's `aidlc-state.md` show open, not folded, in pull and merge requests
  (AI-DLC's part of `.gitattributes` sets this), so a reviewer sees an approval
  (`GATE_APPROVED`, `PLAN_APPROVAL_RECORDED`, `VERIFICATION_COMMAND_RECORDED`)
  or a changed setting arrive. The documents the stages write (specs, plans)
  stay folded. The shared plan and the claims are pushed as refs, not through a
  pull request, so a review does not see them.
- **Turn Lead Sign-off on.** With `/aidlc unit lead-sign-off on` at the lead's
  project, a merge alone does not make a Unit done: it also needs the lead's
  sign-off on the plan, so it is as safe as who can push the plan.
- **Leave plan changes to the lead.** The lead's computer asks before a change
  it did not make counts as the lead's decision there; there is nothing to set
  up.
- **Guard the plan where the host allows it.** Every look reads the plan both
  as the ref `refs/aidlc/plans/<id8>` and as the branch
  `aidlc/plans/<id8>-<label>`, so a rule holds only when it covers both: where
  the git host lets you set one on `refs/aidlc/plans/*` and on the branches
  `aidlc/plans/*`, let only the people who lead push either. Everyone who takes a Unit pushes their claim
  (`refs/aidlc/claims/`, or the branch `aidlc/claims/`), so leave those open to
  them: a take that cannot be pushed is not written, and someone else could
  take the same Unit. Where the host cannot hold a rule on `refs/aidlc/*`
  (GitHub's rulesets on branches and tags do not reach it), push access to the
  repository is the control.

Guards keep an honest agent on the plan the person approved. They do not stop
an agent that works around them, and nothing that arrives by a pull or a fetch
goes through them
([Plan-Approval Guard Hook](06-hooks-and-tools.md#plan-approval-guard-hook): "a
guardrail, not a sandbox"). The `aidlc attest` report has the same limit:
[Commit Provenance](20-commit-provenance.md#2-threat-model) says so, and shows
two ways to make the report prove more: read the review records from a branch
the change's author cannot push to, or require signed commits for them.

## Key Design Decisions

1. **Hybrid execution model (inline + dispatched topologies)** -- Stages requiring user interaction (questions, clarifications, approval iteration) run inline where the conductor has direct conversation access. Stages performing focused, autonomous work (code scanning, code generation) or genuine multi-agent collaboration (the mob) dispatch to subagents per the stage's `mode` topology. A pure-subagent model would prevent mid-stage user interaction; a pure-inline model would not benefit from focused agent specialization or independent perspectives.

2. **Agent personas for inline stages** -- For inline stages, the conductor loads the agent's flat file as context to frame its perspective, rather than delegating to a subagent. This gives the benefits of domain-expert framing (the conductor thinks like an architect during Domain Design) without the costs of subagent context transfer and loss of user interaction.

3. **Two-link Reverse Engineering pipeline** -- Reverse Engineering (`mode: pipeline`) uses a developer subagent for code scanning, then an architect subagent for synthesis and the artifact writes. The conductor acts as the bus (subagents cannot spawn subagents in Claude Code), passing the developer's code scan results to the architect - the chain topology working as designed.

4. **State tracking via aidlc-state.md** -- A single markdown state file tracks stage completion, current status, workspace context, scope configuration, execution plan, and runtime state (revision counts and Construction settings, including the receipt-bound `Construction Verification Command`). Stages report outcomes to the orchestration engine; its internal state transition updates the file, emits lifecycle audit rows, and routes atomically. Stage prose never edits lifecycle checkboxes directly. The PreCompact hook validates the state file structure before context compaction. Stage-level task IDs are resolved at runtime via `TaskList` (matching by subject like "Inception - Requirements Analysis") rather than stored in the state file -- this is more robust after context compaction since it reflects actual task system state.

5. **Stage protocol as shared contract** -- All 34 stages load `stage-protocol.md` for approval gates, question format (tri-mode: Guide Me / Edit File / Chat), completion messages, and state tracking. Recovery and phase governance remain conditional files; reviewer, ensemble, Construction, swarm, and §13 learnings machinery live in five additional conditional modules selected by `directive.protocol_modules`. The learnings module owns the diary and ritual; when absent, neither runs. This preserves consistent behavior without paying the rare-path context cost on every stage.

6. **Two-tier knowledge architecture** -- Methodology knowledge ships with the framework in `knowledge/` (shared principles + per-agent methodology). User-managed team knowledge lives at the space level in `aidlc/spaces/<space>/knowledge/` (a sibling of the space's `intents/`), created empty by the engine and populated by the team. This separates framework upgrades from team customization.

7. **Flat agent files** -- Each agent is a single `.md` file in `agents/` (not a subdirectory with `agent.md` + `knowledge/`). This simplifies the structure and makes agents discoverable. Methodology knowledge lives separately in `knowledge/[agent]/`.

8. **Scope-driven adaptive depth** -- Eleven named scopes (enterprise, feature, mvp, poc, bugfix, refactor, infra, security-patch, classic, workshop, express) plus a plan the agent proposes from freeform words determine which stages execute and at what depth. Each scope is a `.claude/scopes/aidlc-<name>.md` file (identity); membership is a per-stage `scopes:` frontmatter tag, transposed at compile into the EXECUTE/SKIP grid (`.claude/tools/data/scope-grid.json`, authoritative) and compiled into a summary table in `tables.md` beside the orchestrator skill (informational). The plan proposal step hands each scope's `keywords` from its `.md` frontmatter to the agent as hints; no tool matches them. The user can override at any approval gate.

9. **Rules stay method, not reference** -- The active space memory layer (`aidlc/spaces/<active-space>/memory/`, pulled in via the `.claude/rules/aidlc.md` @-import stub) holds the framework's working defaults and the guardrails. Everything else (verification, brownfield safeguards, audit format, adaptive patterns) lives in `knowledge/aidlc-shared/` or the static/conditional protocol files. This prevents context bloat in non-AI-DLC conversations since rules are always loaded.

10. **Self-learning loop** -- When a human corrects agent behavior, the correction can become a persistent Rule. The §13 Learnings Ritual (tool-as-actor: `aidlc-learnings.ts` surfaces and persists; the user confirms) writes each confirmed learning as a practice into the active space memory layer — `aidlc/spaces/<active-space>/memory/project.md` (default), one-click promote to `memory/team.md` — applying from the next stage delivery of the in-flight workflow — or scaffolds a Sensor, which binds at the next stage-graph compile. See [Rule System](08-rule-system.md).

11. **Phase boundary verification** -- Traceability checks run at the end of Ideation, Inception and Construction (the Initialization->Ideation transition has none), written by the phase's last stage to `<record>/verification/`. This catches missing requirements-to-design links, orphaned artifacts, and inconsistencies before downstream stages build on incomplete foundations.

12. **Hook-based audit logging** -- A PostToolUse hook on Write/Edit operations automatically logs artifact creation and modification to the intent's `audit/` shards. A PreCompact hook validates state file structure before context compaction. A SubagentStop hook logs subagent completions. The 145-event taxonomy (defined in `knowledge/aidlc-shared/audit-format.md`; see [State Machine](12-state-machine.md) for the emitter registry) enables post-hoc analysis -- key events include `STAGE_STARTED`, `STAGE_COMPLETED`, `DECISION_RECORDED`, `SCOPE_CHANGED`, and `RULE_LEARNED`.

13. **No nested delegation** -- The conductor (SKILL.md) performs every agent Task call. Agents never invoke each other or spawn subagents. This keeps the delegation graph flat and debuggable.

14. **Session resume** -- Bare `/aidlc` in a new session carries on from the checkpoint; the person can ask to redo the current stage, jump to a specific stage, or start fresh (a new intent alongside). Gives users fine-grained control over workflow navigation without manual state file editing.

15. **Stage/Phase jump commands** -- `--stage <slug|#>` and `--phase <name|#>` jump directly to a specific stage or phase. `--scope <scope>` sets or overrides the workflow scope. Forward jumps mark intermediate stages as `[S]` (skipped); under solo unit-major Construction, and on a team's main checkout that works every Unit itself, a jump to the step the walk is on just continues it, a jump to a later per-unit step moves only the Unit in flight on, and any other forward jump names what it skips or starts over (on a team's main a jump past the per-unit stages leaves them open for the teams instead: 03-orchestrator.md, jump step 4); backward jumps reset downstream stages to `[ ]` and replay forward from the target. Composable with each other.

## Directory Structure: Tests

```
tests/
+-- run-tests.ts              # Native Bun test runner (all levels, flag-selectable)
+-- run-tests.sh              # POSIX compatibility wrapper for run-tests.ts
+-- gen-coverage-registry.ts  # Builds the coverage registry fresh from covers: headers; --check --base is CI's ratchet
+-- .coverage-registry.json   # Local only (gitignored): the registry a plain generator run writes
+-- README.md                 # Discoverable suite index + quick reference
+-- lib/
|   +-- bun-junit-to-meta.ts  # Bun JUnit -> runner metadata glue
+-- harness/                  # Shared TS helpers: fixtures, sdk-drive, tui-drive, windows/
+-- fixtures/                 # State files, stub projects, RE artifacts
+-- hooks/
|   +-- pre-commit            # Git hook: runs the default levels (smoke + unit + integration)
+-- smoke/                    # Level: structural validation (no LLM, seconds)
+-- unit/                     # Unit, process, and workflow contracts (no LLM)
+-- integration/              # Level: cross-component contracts + live stage/CLI utilities
+-- e2e/                      # Level: full lifecycle, worktree, rendered terminal journeys
```

Every test is a `t*.test.ts` file run under `bun` — there are no shell test
files. The four directories are the suite's four levels.

## Testing

The project's test suite is **entirely TypeScript** (zero `.sh` test files) and
organized into four levels — `smoke`, `unit`, `integration`, `e2e` — that map
onto the classic three-layer pyramid (smoke + unit = L1 Protocol, integration =
L2 Stage, e2e = L3 Acceptance). Being all-TS makes the suite cross-platform by
construction: the same files run identically on macOS, Linux, and native
Windows. Tests validate everything from file existence to rendered-terminal
journeys, ensuring that changes to hooks, agents, stages, or settings do not
introduce regressions.

### Test Levels

| Level | Directory | What It Covers |
|-------|-----------|----------------|
| **Smoke** (L1) | `tests/smoke/` | File existence, agent/stage/protocol structure, SKILL.md graph consistency, settings.json schema. Fast structural checks that catch missing or misnamed files. No LLM. |
| **Unit** (L1) | `tests/unit/` | Hooks, CLI tools, stage/agent frontmatter, knowledge inventory, and orchestration-engine contracts. This execution tier currently includes unit, process/adapter, and deterministic workflow tests; the directory does not imply single-component isolation or low cost. No LLM. |
| **Integration** (L2) | `tests/integration/` | Cross-component contracts (scope-to-stage mapping, stage-agent cross-checks, protocol compliance, audit/runtime-graph end-to-end) and the live stage/CLI utilities driven through the `claude` CLI or SDK. The live files skip cleanly when `claude` is absent. |
| **E2E** (L3) | `tests/e2e/` | Full lifecycle and worktree primitives, plus the rendered-terminal (`tui-drive.ts`) journeys that prove answering real AskUserQuestion gates advances disk state. The live journeys require `claude` + Bedrock creds and are gated behind `AIDLC_TUI_LIVE=1`. |

For the full test strategy, the coverage registry, and how to add tests, see [Testing](09-testing.md).

## Cross-References

- [Orchestrator](03-orchestrator.md) -- SKILL.md deep-dive
- [Stage Protocol](04-stage-protocol.md) -- behavioral contract
- [Agent System](05-agent-system.md) -- agent structure and configuration
- [Hooks and Tools](06-hooks-and-tools.md) -- hook implementations
- [Knowledge System](10-knowledge-system.md) -- two-tier architecture
- [Diagrams](diagrams.md) -- all Mermaid diagrams in one place
