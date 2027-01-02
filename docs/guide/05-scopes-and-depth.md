# Scopes, Depth, and Test Strategy

Scopes control **which stages execute**. Depth controls **how much detail** each stage produces. Test strategy controls **how many tests** are generated. Together, they adapt the lifecycle to your task — from a comprehensive enterprise feature to a quick bugfix.

This chapter is the detailed routing reference. If you are choosing what kind
of workflow to run, start with [Workflow Profiles](workflow-profiles.md), where
the same scopes are explained in user-facing terms.

To generate the `/aidlc` command without assembling the flags by hand, use the
[Interactive Composer](05-1-interactive-composer.md): pick a scope, adjust its
settings and stages, and copy the command.

---

## The 11 Core Scopes

Core ships 11 named scopes. Each scope defines a stage set, a default depth level, and a default Guard Policy value (strict on `enterprise`; off on the rest; see [Guard Policy](13-customization.md#guard-policy) for what the value does and how to set it). Plugin installs can add more scopes, and an install can narrow which plugin scopes are visible with `aidlc engine plugin select <names>`. When a `plugins` selection disables core (`aidlc` omitted), the core scope files remain installed but are not valid runtime scopes until core is re-enabled; the Initialization stages still run for every enabled scope.

Each scope's stage count below is the stages it runs after Initialization's three setup stages, which every scope runs first: the count `/aidlc --help` gives, and the count its plan offer and each stage's start give on existing code. On a new project the offer leaves out Reverse Engineering, so for a scope that runs it the offer says one fewer.

### enterprise

**Use when:** Building a regulated enterprise feature that requires full audit trail, compliance review, and production-grade operations.

- **Stages:** All 31
- **Default depth:** Comprehensive
- **Includes:** Full compliance, security, and operations stages

### feature

**Use when:** Building a new feature of any size with the full 34-stage lifecycle. Select it explicitly with `--scope feature` or `/aidlc-feature`.

- **Stages:** All 31
- **Default depth:** Standard
- **Includes:** All stages, standard artifact detail

### mvp

**Use when:** Building a greenfield minimum viable product. Skips late-stage operations but retains full design and construction.

- **Stages:** 20 of 31
- **Default depth:** Standard
- **Skips:** All 7 Operation stages (deployment pipeline, environment provisioning, deployment execution, observability, incident response, performance validation, feedback) plus Market Research, Team Formation, and Approval Handoff from Ideation, and Code Review (3.6) (11 skipped, 20 executed)

### poc

**Use when:** Proving feasibility quickly. Skips most Ideation and Inception stages, focuses on getting to code fast.

- **Stages:** 5 of 31
- **Default depth:** Minimal
- **Skips:** Market Research, Feasibility, Team Formation, Mockups, User Stories, all Operation stages
- **Plan approval:** Off. Once a code plan is written you see one line naming it, code generation starts, and the line says you can ask to go over the plan at any time; you can also ask to see a plan before it is built, or to be asked about every plan

### bugfix

**Use when:** Fixing a specific bug. Streamlined path through code generation and testing.

- **Stages:** 6 of 31
- **Default depth:** Minimal
- **Includes:** Deployment Pipeline and Deployment Execution so the verified fix ships
- **Skips:** Market Research, Feasibility, Team Formation, Mockups, design and architecture stages, environment provisioning, and broader operational readiness
- **Ceremony:** No stage diary and no "Keep that for next time?" question after a correction, and no summary to confirm before an artifact is written. Sensors, every stage approval, and plan approval stay on, and each stage runs with its lead agent only; type `/aidlc --learnings on`, `/aidlc --summary-confirmation on`, or `/aidlc --collaborators on` to bring one back for this piece of work

### refactor

**Use when:** Cleaning up or restructuring existing code without changing functionality.

- **Stages:** 7 of 31
- **Default depth:** Minimal
- **Includes:** Functional Design plus Deployment Pipeline and Deployment Execution
- **Skips:** Similar to bugfix — focused on code analysis, design, implementation, and deployment through the existing path

### infra

**Use when:** Making infrastructure changes (new environments, CDK/CloudFormation updates, cost optimization).

- **Stages:** 12 of 31
- **Default depth:** Standard
- **Skips:** User-facing stages (stories, mockups, user flows) — focuses on architecture, infrastructure, and deployment
- **Writes the IaC in:** Code Generation, under Plan Approval, from the Infrastructure Design; Build and Test then runs the IaC checks, and Environment Provisioning applies it

### security-patch

**Use when:** Responding to a CVE or security vulnerability. Fast path through security-relevant stages.

- **Stages:** 7 of 31
- **Default depth:** Minimal
- **Skips:** Market Research, Team Formation, Mockups, non-security design stages

### classic

**Use when:** You want v1-style ceremony: Inception and Construction, with a human approval at each stage (in Construction, per Unit when the work has Units). Conditional stages adapt to the project at runtime; Operation remains a placeholder. Stage-declared execution modes are unchanged; collaborators are off, so each stage runs with its lead agent only (`/aidlc --collaborators on` brings the support agents in).

- **Stages:** 15 of 31
- **Default depth:** Standard
- **Default test strategy:** Standard
- **Skips:** All Ideation stages (1.1-1.7), Code Review (3.6), CI Pipeline (3.8), and all Operation stages (4.1-4.7)
- **Keywords:** None; selected explicitly or used as the implicit default
- **Ceremony:** Walking skeleton and summary confirmation off. Sensors run and the learnings ritual runs. Reviews are advisory (one pass per stage, findings at the approval gate; with Guard Policy off or relaxed the agent first fixes its own slips the review found and has them checked once); reviews of Units a swarm builds keep the stage's own class.

Override ceremonies for an intent with `/aidlc --sensors on|off`, `/aidlc --learnings on|off`, `/aidlc --summary-confirmation on|off`, `/aidlc --plan-approval on|off`, or `/aidlc --collaborators on|off`. The global kill switches `AIDLC_DISABLE_SENSORS=1`, `AIDLC_DISABLE_LEARNINGS=1`, `AIDLC_DISABLE_SUMMARY_CONFIRMATION=1`, `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1`, and `AIDLC_DISABLE_COLLABORATORS=1` force them off. Apart from plan approval, which only you turn off, approval gates, human-turn authority, audit, and team write protection still apply. See [ceremony customization](13-customization.md#ceremony-switches).

#### Fewer stops for a workshop or small work

Two per-stage checks can add stops to a long run: the learnings question
after a correction and the summary confirmation. To start a plan without them,
type both switches with the request, so the new work is created with them off:

```
/aidlc workshop --learnings off --summary-confirmation off <the work>
```

| Switch | What it removes at each stage | What you lose |
|--------|-------------------------------|---------------|
| `--learnings off` | The "Keep that for next time?" question before the approval gate of a stage where you corrected the agent, and the stage diary (`memory.md`) | Nothing from this work is written to `memory/project.md` or `memory/team.md`, so the next run does not pick up what this one taught. Practices already in memory still load |
| `--summary-confirmation off` | The `Looks correct` check on a summary of your answers before the stage writes its artifact | The stage writes straight from your answers. A misread answer shows up in the artifact at the approval gate, where fixing it costs a revision |

Neither switch removes a stage's questions or its approval gate. `bugfix` and
`express` already start with both off, and `classic` with summary confirmation
off. On work already under way, ask for either one in your own words, or type
`/aidlc --learnings off` or `/aidlc --summary-confirmation off`; summary
confirmation goes off only when you ask for it.

#### Upgrading an in-flight classic intent

The saved stage plan is preserved: an older classic intent whose Operation
stages are recorded as `EXECUTE` still runs them, and routing, next-stage lookup,
and status follow that recorded plan. New classic intents use the smaller grid.
Ceremony defaults change immediately when the old intent has no saved ceremony
fields: Sensors and Learnings resolve to `on`, while Summary Confirmation
resolves to `off` from classic. Enable summary confirmation with `/aidlc --summary-confirmation on`, or ask for
it in your own words.
Saved per-intent ceremony choices remain in effect.
Environment kill switches still take precedence.

Classic's reviewer cap also changes immediately: reviewer-bearing stages run
one advisory pass unless overridden. A per-work `--review` level replaces the
scope cap but cannot exceed a stage's own review class: `--review adversarial`
restores adversarial review on the stages that declare it, stages declared
advisory stay advisory, and `--review none` still lowers it. To run the previous classic graph, with CI
Pipeline and the Operation stages, change the intent to workshop with
`aidlc engine scope change --scope workshop`; workshop retains the full
Inception-through-Operation plan and uses a Minimal test strategy by default.
Preserve a production Standard test strategy if needed by adding
`--test-strategy standard` to that scope change.

### workshop

**Use when:** Running a facilitated workshop or training lab with the established
full Inception-through-Operation lifecycle and a lighter teaching test floor.

- **Stages:** 23 of 31
- **Default depth:** Standard
- **Default test strategy:** Minimal
- **Skips:** All Ideation stages (1.1-1.7) and Code Review (3.6)
- **Keywords:** `workshop`, `lab`, and `training`

### express

**Use when:** You want the lightest path from requirements through code and test to a conditional deploy tail, with no design pass or reviewer dispatch.

- **Stages:** 7 of 31
- **Default depth:** Minimal
- **Review cap:** None
- **Includes:** Initialization, conditional Reverse Engineering, Requirements Analysis, Code Generation, Build and Test, and the conditional Deployment Pipeline, Deployment Execution, and Observability Setup stages
- **Skips:** Ideation, design, Units Generation, Delivery Planning, CI Pipeline, environment provisioning, and the late operations stages
- **Plan approval:** Off, like poc: each code plan is built as written after one line naming it, which says you can ask to go over it at any time

---

## Scope Routing Table

Authoritative data lives in the `.claude/scopes/aidlc-<name>.md` files (scope identity), plugin scope files, plus each stage's `scopes:` frontmatter (membership), compiled into `.claude/tools/data/scope-grid.json`. The compiled grid contains only scopes enabled by the current plugin selection. Run `aidlc engine gen scope-table` for the live compiled table (and `aidlc engine orchestrate help` for the user-facing workflow and scope one-liners).

| Scope | EXECUTE / Total | Depth | Test Strategy | Use Case |
|-------|-----------------|-------|---------------|----------|
| `enterprise` | 34 / 34 | Comprehensive | Comprehensive | Regulated enterprise feature, full audit trail |
| `feature` | 34 / 34 | Standard | Standard | Full lifecycle for new features |
| `mvp` | 23 / 34 | Standard | Standard | Greenfield, skip late operations |
| `poc` | 8 / 34 | Minimal | Minimal | Prove feasibility fast |
| `bugfix` | 9 / 34 | Minimal | Minimal | Fix and deploy a specific bug |
| `refactor` | 10 / 34 | Minimal | Minimal | Clean up and deploy existing code |
| `infra` | 15 / 34 | Standard | Standard | Infrastructure change |
| `security-patch` | 10 / 34 | Minimal | Minimal | CVE response |
| `classic` | 18 / 34 | Standard | Standard | V1-style Inception + Construction — the implicit default |
| `workshop` | 26 / 34 | Standard | Minimal | Facilitated lifecycle with teaching-oriented tests |
| `express` | 10 / 34 | Minimal | Minimal | Requirements to conditional deploy, no design or reviewers |
| (proposed) | Varies | Varies | Varies | The agent proposes one from your freeform intent; you confirm it |

Scopes differ by an order of magnitude in ceremony: `poc` runs a narrow single-pass path, while `feature` runs 31 stages after Initialization with 31 approval gates (30 of each on a new project, where Reverse Engineering is skipped) and six stages that repeat for each Unit of Work in Construction (four design stages, Code Generation and Code Review). The scope confirmation line names the effective numbers - stage count, approval-gate count, and any per-unit fan-out - computed from the compiled grid and workspace scan, never estimated. Greenfield work excludes reverse engineering, and scopes that skip `units-generation` omit the per-unit clause because no Unit DAG exists. You know what you are consenting to before the workflow starts.

> **Per-project default scope:** teams can pre-set the default scope for a project by setting `AWS_AIDLC_DEFAULT_SCOPE` in `.claude/settings.json`. See [Customization § Per-Project Default Scope](13-customization.md#per-project-default-scope).

---

## Stage-by-Scope Matrix

The routing table above gives the counts; this matrix shows exactly **which** stages execute under each stock scope, so you can see what you will walk through before starting a workflow. A ✓ means the stage is EXECUTE under that scope; an empty cell means SKIP. Stage numbers and names match [Phases and Stages](04-phases-and-stages.md).

<!-- BEGIN scope-stage-matrix: derived from each stage's `scopes:` frontmatter via the compiled scope-grid.json — kept in sync by tests/unit/t244-scope-matrix-doc-sync.test.ts; do not hand-edit cells without re-checking that test -->
| # | Stage | `enterprise` | `feature` | `mvp` | `poc` | `bugfix` | `refactor` | `infra` | `security-patch` | `classic` | `workshop` | `express` |
|---|-------|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 0.1–0.3 | Initialization (all 3 stages) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 1.1 | Intent Capture & Framing | ✓ | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |
| 1.2 | Market Research | ✓ | ✓ |  |  |  |  |  |  |  |  |  |
| 1.3 | Feasibility & Constraints | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |  |
| 1.4 | Scope Definition | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |  |
| 1.5 | Team Formation | ✓ | ✓ |  |  |  |  |  |  |  |  |  |
| 1.6 | Rough Mockups | ✓ | ✓ | ✓ |  |  |  |  |  |  |  |  |
| 1.7 | Approval & Handoff | ✓ | ✓ |  |  |  |  |  |  |  |  |  |
| 2.1 | Reverse Engineering | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |  | ✓ | ✓ | ✓ | ✓ |
| 2.2 | Practices Discovery | ✓ | ✓ | ✓ |  |  |  | ✓ |  | ✓ | ✓ |  |
| 2.3 | Requirements Analysis | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 2.4 | User Stories | ✓ | ✓ | ✓ |  |  |  |  |  | ✓ | ✓ |  |
| 2.5 | Refined Mockups | ✓ | ✓ | ✓ |  |  |  |  |  | ✓ | ✓ |  |
| 2.6 | Domain Design | ✓ | ✓ | ✓ |  |  |  |  |  | ✓ | ✓ |  |
| 2.7 | Units Generation | ✓ | ✓ | ✓ |  |  |  |  |  | ✓ | ✓ |  |
| 2.8 | Contract Design | ✓ | ✓ | ✓ |  |  |  |  |  | ✓ | ✓ |  |
| 2.9 | Delivery Planning | ✓ | ✓ | ✓ |  |  |  |  |  | ✓ | ✓ |  |
| 3.1 | Functional Design | ✓ | ✓ | ✓ |  |  | ✓ |  |  | ✓ | ✓ |  |
| 3.2 | NFR Requirements | ✓ | ✓ | ✓ |  |  |  | ✓ | ✓ | ✓ | ✓ |  |
| 3.3 | NFR Design | ✓ | ✓ | ✓ |  |  |  | ✓ |  | ✓ | ✓ |  |
| 3.4 | Infrastructure Design | ✓ | ✓ | ✓ |  |  |  | ✓ |  | ✓ | ✓ |  |
| 3.5 | Code Generation | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 3.6 | Code Review | ✓ | ✓ |  |  |  |  |  |  |  |  |  |
| 3.7 | Build and Test | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 3.8 | CI Pipeline | ✓ | ✓ | ✓ |  |  |  | ✓ |  |  | ✓ |  |
| 4.1 | Deployment Pipeline | ✓ | ✓ |  |  | ✓ | ✓ | ✓ | ✓ |  | ✓ | ✓ |
| 4.2 | Environment Provisioning | ✓ | ✓ |  |  |  |  | ✓ |  |  | ✓ |  |
| 4.3 | Deployment Execution | ✓ | ✓ |  |  | ✓ | ✓ | ✓ | ✓ |  | ✓ | ✓ |
| 4.4 | Observability Setup | ✓ | ✓ |  |  |  |  | ✓ |  |  | ✓ | ✓ |
| 4.5 | Incident Response | ✓ | ✓ |  |  |  |  |  |  |  | ✓ |  |
| 4.6 | Performance Validation | ✓ | ✓ |  |  |  |  |  |  |  | ✓ |  |
| 4.7 | Feedback & Optimization | ✓ | ✓ |  |  |  |  |  |  |  | ✓ |  |
| | **Total stages** | **34** | **34** | **23** | **8** | **9** | **10** | **15** | **10** | **18** | **26** | **10** |
<!-- END scope-stage-matrix -->

A ✓ marks static scope membership — it means the stage is included in the scope's plan, not that it will unconditionally execute. CONDITIONAL stages may be skipped at runtime when their condition does not hold (for example, Reverse Engineering only runs for brownfield projects), and pending stages can be reshaped through an approved composer proposal (see [the composer](#the-adaptive-composer)). Composed (custom) scopes are not listed here — their grids live in `scope-grid.json` alongside the stock ones.

---

## The Agent Proposes the Plan

You don't have to specify a scope explicitly. Describe what you want, and the
agent proposes a plan from your words:

```
/aidlc Build a REST API for inventory management
```

The engine keeps your request and hands it to the agent with every plan AI-DLC
ships on this project: how many stages each runs here, what it is for, and the
hint words its author wrote in the plan file (`keywords:` in
`scopes/aidlc-<name>.md`). The hints are read by the agent, like the rest of
your words; no tool matches them. The agent proposes the plan that fits what
you described, and you get one question with it, straight from the compiled
grid. For `/aidlc Fix the timeout on the export endpoint` in a new project it
read like this; on an existing codebase bugfix also runs Reverse Engineering, so
the line says 6 stages and 6 approval gates:

```text
 Plan
 I'd run the "bugfix" plan for: "Fix the timeout on the export endpoint" - 5 stages, 5 approval
 gates. Do you want me to go ahead with it, use a different plan, or tailor one to this task?
 > 1. Go ahead with the "bugfix" plan
      5 stages focused on fixing this specific bug.
   2. Use a different plan
      Pick another ready-made plan.
   3. Tailor a plan to this task
      Have a plan composed specifically for this fix.
   4. Type something.
   5. Chat about this
```

Go ahead to proceed, use a different plan (the agent lists the others with
their length; you pick one or type its name), or tailor one to course-correct
before the workflow starts. When no ready-made plan fits what you described, the
agent offers to tailor one instead ("None of the ready-made plans is an obvious
fit for ..."), with the plans you can pick directly listed beside it. Settings
you typed with the request (`--depth minimal`, `--learnings off`) ride the
question's answers, so the work starts with them. Whichever plan is proposed,
confirm that it fits your intent: the choice is yours at the question.

---

## The Adaptive Composer

The default plan, used when none is named or proposed, is `classic` (a project
can change it with `AWS_AIDLC_DEFAULT_SCOPE`). In the user-facing flow,
the agent reads your request and either proposes a ready-made plan or, when none
fits, offers to tailor one; nothing starts before you answer. You can also force
composition:

```
/aidlc compose "harden the deployment pipeline and add observability"
/aidlc-compose "same thing, as a typeable shortcut"
/aidlc compose --report sonar.json     # compose from a scan report
/aidlc --new-scope "..."               # force a custom plan even on a stock match
```

The composer agent reads your task, then estimates five implementation-entropy components - intent ambiguity, codebase structural uncertainty, verification entropy, risk, and unresolved assumptions - and composes the minimum viable workflow: the least sufficient EXECUTE/SKIP grid that still produces every artifact the outcome depends on. Structural estimates ground in CodeKB MCP call-graph and component analysis when a CodeKB server is configured and indexed (an optional external tool; nothing ships with AI-DLC); otherwise the composer falls back to the bounded workspace scan (brownfield/greenfield, languages). The proposal comes to you as a short offer: two or three sentences on what kind of change this looks like, how much process the composer suggests and the steps in plain terms, then one line with the plan's name, stage count and approval questions, and rows for its Guard Policy and its scope settings that you can change before approving. Unless you set a depth yourself, that line also names the depth the work starts at: minimal, standard or comprehensive, which is how much detail each document gets. When a tailored plan skips a stage the stock scope it runs on would run, or a stage that a stage it keeps uses (beyond what that scope leaves out by design), the offer says so once, in one line naming every one ("This plan skips Units Generation, which Contract Design, Functional Design and Code Generation use, and Deployment Execution"). Ask, and the agent shows the score breakdown (each component with a LOW/MED/HIGH band and its evidence) and the reason for every EXECUTE and SKIP. On existing code a tailored plan always includes Reverse Engineering, which checks the code map an earlier scan left before it scans again, unless the composer has CodeKB evidence and proposes leaving it out (see CodeKB grounding below). When the plan is created, its scores and their evidence method are kept on the work's first audit entry. You approve, edit, or reject; nothing is written and no workflow starts before an explicit approval. A plan applies to the piece of work it was approved for, so composing never adds to your scope list unless you ask. On approve:

- If the proposal MATCHED a stock scope, AI-DLC creates the workflow with that scope directly (a scan report full of code-level findings usually routes to `bugfix` or `security-patch` this way).
- For a CUSTOM plan, AI-DLC creates the workflow on the nearest suitable stock scope (one with no walking skeleton and no test strategy other than the plan's depth, so the plan runs as the gate showed it; for a new project, one meant for new work rather than `bugfix`, `refactor`, or `security-patch` when one fits) with the plan's own stage changes and depth, in the same turn, and writes no scope file. The work's state records `Plan: <name>`, the name the composer suggested and the gate showed (`tailored plan` when it gave none), and `/aidlc status` shows it; the scope the plan runs on is not named there. The gate for a custom plan has a second approval, **Approve and save as scope**: it asks for a name (the composer suggests one) and keeps the plan as a reusable scope as well.
- To keep a plan later, ask in plain words ("save this plan as quick-fix"). AI-DLC runs `aidlc engine scope save --name quick-fix`, which writes the running work's current plan, with its settings and Guard Policy, as a scope, and names the command that reuses it (`/aidlc --scope quick-fix "..."`). A saved scope resolves like any stock scope, survives a graph recompile and an engine reinstall, and travels between harnesses (see [Where a saved scope is stored](#where-a-saved-scope-is-stored)).
- Every front/report proposal carries a nonblank `creationDescription`. When the compose request included task text, it is that text verbatim; a request too long for one step is named in the dispatch by its stored copy instead, and the composer then writes a short summary of the work in its own words, so a brief of any length still fits one step and the creation keeps the original words; report-only and task-less proposals derive it from the approved findings/plan. A report-only or task-less same-turn creation passes it, with the composition's `--request` id, which ties the work to that gate, after the literal `--` delimiter as one shell-safe argv value (POSIX single-quoted when rendered in a shell), so the state Project field and intent-record slug preserve descriptions that contain shell metacharacters or begin with a flag. A compose approval cannot continue with only a scope and no description.
- In a project that already holds other work with none selected (a fresh clone of a repository whose intent records are committed, for example), AI-DLC first asks whether the approved plan is part of that work, separate new work, or a change to it. Choosing separate new work creates the plan you approved, with its stage changes and settings; naming a different stock plan there starts that plan with the same settings, without the approved plan's own stage changes. Either way the work starts once, and a "skip plan approval" you said at the gate still applies.

**Settings at the gate:** besides the stage grid, a front/report proposal names the plan's Guard Policy and its six scope settings (`sensors`, `learnings`, `summary_confirmation`, `plan_approval`, `collaborators`, and `review_cap`), each group on its own row with a one-line reason. That lets a composed plan trim the ceremony inside its stages as well as the stages themselves: a small, well-understood fix might run with sensors and learnings off and reviews capped at advisory. A matched proposal starts from the stock scope's values. A custom plan picks its own stages but starts from the `classic` scope's ceremony, the workflow you get without composing: Guard Policy off, summary confirmation and collaborators off, reviews advisory, and sensors, learnings, and plan approval on. The composer moves a setting only when your task gives it a reason (summary confirmation comes back on only when the task is highly ambiguous) and keeps Guard Policy off unless a memory layer holds it strict; you can raise it on the gate. Either way, values that differ from the stock scope the plan runs on apply to this piece of work only, with no new scope file, and a plan you save stores them in its frontmatter. Ask for any change before approving and it is made; lowering a stock plan's Guard Policy makes it a custom plan, on a stock scope that carries that value. Plan approval keeps the value the gate shows, so a custom plan keeps it on even when the stock scope it runs on builds without asking; say "skip plan approval for this work" at the gate and the work is created with it off, set by you. No other setting removes an approval gate. Mid-workflow, ask in plain words ("turn sensors off", "give this full reviews") and the change is applied to the running work without a gate (see [Ceremony Switches](13-customization.md#ceremony-switches)); a review level set for the piece of work replaces its scope's ceiling, so stronger reviews change no stages, and setting the scope's own level returns to its normal reviews. A setting the composer suggests on its own during a mid-workflow compose appears on the gate and applies only if you approve it. Turning summary confirmation off mid-workflow is a change you make yourself: ask in plain words ("skip the looks correct check from now on") or approve it on the gate, and the agent turns it off and says so in one line, with your words and how to turn it back on. Plan approval is turned off only by you, in your own words or by typing `/aidlc config set plan-approval off`; the composer never proposes turning it off mid-workflow.

**CodeKB grounding (optional):** CodeKB is an external MCP server that serves pre-computed structural analysis of a codebase (call graphs, component inventories, cross-package coupling). AI-DLC does not ship or require it - without it the composer scores structure from the bounded workspace scan, which is the normal path. When you do connect one, the composer uses it as the sole structural evidence source and cites it in the proposal (`method: codekb`). How to connect it depends on the harness: on Claude Code add the server to your project's `.mcp.json` (subagents inherit session MCP servers); on Codex add an `mcp_servers` entry to your `config.toml`; on opencode add it to your opencode config; on Copilot CLI add it to `~/.copilot/mcp-config.json`, and in VS Code to `.vscode/mcp.json`. On Kiro add it to `.kiro/settings/mcp.json` (or your own `~/.kiro/settings/mcp.json`) without `"disabled": true`: on Kiro CLI's v2 engine then run config again, which grants it to the composer agent; on its v3 engine and on Kiro IDE the composer gets it as it is. Do not confuse CodeKB with the framework's own "codekb" directory (`aidlc/spaces/<space>/codekb/`) - that is the local artifact store the Reverse Engineering stage writes, unrelated to the MCP server. Note that with CodeKB evidence the composer may propose skipping Reverse Engineering; the proposal must disclose that downstream stages then run without that local store, and you decide at the gate.

**Keyword hygiene:** saved scopes ship with `keywords: []`, so a saved plan carries no hints into the agent's plan proposal step. Giving it hints for future prompts is an explicit choice when you save it (`scope save --keywords <word,...>`, single words; a hint another plan already has is saved too, and the save says in one line that the plan proposal lists it under both), never a side effect.

**In-flight recompose:** mid-workflow, `/aidlc compose` proposes re-shaping the PENDING stages of the running workflow - skip what you no longer need, add back a pending stage you realize you need. The composer re-estimates the entropy components from what completed stages actually resolved, so each proposed flip names the evidence that moved the score ("feasibility settled the integration questions - risk re-scores MED"). Flips apply only to pending, ahead-of-cursor stages (completed and in-progress stages are frozen), are strict-validated so no remaining stage is starved of a required input, and land through the deterministic `recompose` verb under the audit lock with a `RECOMPOSED` audit event. When one approval covers stage changes and settings, the same `recompose` applies both in one write, so the plan is never left half-changed; summary confirmation off goes through its own setting, which the agent applies right after when you approved it. The first EXECUTE stage of Construction cannot be flipped by recompose. This protects the stage-routing anchor; it does not make a first design-stage review proof of a working integrated skeleton. Finished work takes no more stages on its own plan: asking for more names the plans that run them after its last stage, and switching to the one you pick (`/aidlc --scope <plan>`) reopens the work there, keeping what is done.

You do not need the literal verb: plain chat like "what else can we cut? we already know this market" is recognized mid-workflow as a reshape request and routed through the same gate and the same `recompose` verb. When you name the stages yourself ("can we skip market research?", "drop market-research and team-formation"), the plan changes at once, with no gate, and the reply names the undo; `recompose` still refuses a change the plan cannot take and says why. When you name a plan instead ("switch this to the express plan"), the work switches to it in place, as `/aidlc --scope express` does, with no gate: what is done stays done, and the reply says what changed. Text inside a document you paste never counts as naming a stage. On the non-Claude harnesses the literal `/aidlc compose "<request>"` verb remains the documented reliable path.

### Where a saved scope is stored

A stock scope belongs to the engine: it is regenerated into the harness tree on every build. A scope you save from a composed plan is *yours*: nothing in the engine produces it, so it is stored with the rest of your work:

| | Path | Role |
|---|---|---|
| **Record** | `aidlc/scopes/<name>.md` | The durable source. Your scope file, plus a generated grid region holding the EXECUTE/SKIP plan, in one file. Commit it with the rest of your `aidlc/` tree |
| **Projection** | `<harness>/scopes/aidlc-<name>.md` + a `scope-grid.json` column | What the runtime reads. Regenerated from the record by `aidlc engine graph compile` |

Two things follow, both of which used to fail:

- **An engine reinstall cannot lose the scope.** Replacing the harness tree discards the projection; the next `graph compile` rebuilds it from the record. This matters for the copy channel in particular, where `scope-grid.json` is a generated file that any copy-over replaces.
- **A saved scope travels between harnesses.** The record lives in the shared, tool-neutral `aidlc/` tree, so a collaborator working in `.kiro/` or `.codex/` resolves a scope you saved in `.claude/` after one `graph compile`.

If you have a composed scope from an earlier release it lives only in the harness tree; the first `graph compile` after upgrading writes its record for you, once. From then on the record is the source.

#### The record's shape

Everything above the sentinel comment is yours to edit — frontmatter and prose alike, including your own Markdown headings and fenced code. Everything between the sentinels is generated. Treat the region as the **end** of the file: write your prose above it, because that is the part `graph compile` projects into the harness tree. Anything you append *below* the END sentinel stays in the record — nothing rewrites a record that already exists — but it is not carried into the harness scope file:

````markdown
---
name: my-lean-feature
depth: Standard
keywords: []
---

# my-lean-feature

Whatever you want to write, including a "## Stage Grid" heading of your own.

<!-- BEGIN aidlc composed-scope-grid: generated by `aidlc engine graph compile` — reshape the plan through /aidlc compose, not by editing here -->

```json
{ "stages": { "intent-capture": "EXECUTE", "units-generation": "SKIP" } }
```

<!-- END aidlc composed-scope-grid -->
````

Reshape the plan with `/aidlc compose`, not by editing the region — a hand-edited grid is not validated against the stage graph, so it can starve a stage of an input it requires.

Editing the part above the sentinel is fine, but note that `graph compile` writes the harness scope file only when it is **missing**; it does not overwrite one you have edited. So if you change `depth` or `description` in the record, delete `<harness>/scopes/aidlc-<name>.md` and recompile to re-project it. The plan itself always comes from the record, so this only affects descriptive fields.

#### When a record is unreadable

A record missing its frontmatter, its `name`, or its generated grid region **stops** `graph compile` and `aidlc update` with the file path and the required edit named — it is committed work, so it is never silently skipped. Repair the named file, or delete it: if the harness projection is still present, the next compile back-fills a fresh record from it. `/aidlc --doctor`'s **Composed scope durability** check reports a scope file with no grid column, a record that has not been projected yet, and a runnable workflow whose scope no longer resolves.

---

## The 3 Depth Levels

Depth controls the detail level of artifacts produced at each stage. The scope sets a default depth, but you can override it.

| Depth | Artifact Detail | When to Use |
|-------|----------------|-------------|
| **Minimal** | Core essentials only. Short documents, key decisions, minimal supporting analysis. | Quick fixes, patches, proofs of concept |
| **Standard** | Balanced detail. Complete requirements, architecture decisions with rationale, thorough test plans. | Most features and MVPs |
| **Comprehensive** | Full enterprise detail. Exhaustive requirements, compliance matrices, detailed NFR specifications, complete audit documentation. | Regulated features, enterprise deployments |

### How depth affects stages

At each stage, the agent adjusts its output based on the active depth:

- **Minimal:** 1-2 page artifact, key decisions only, skip optional sections
- **Standard:** Complete artifact, all required sections, concise rationale
- **Comprehensive:** Expanded artifact, optional sections included, detailed justification, compliance cross-references

### Overriding depth

You can change the depth at three points:

1. **Via the `--depth` CLI flag** — override depth at invocation time:
   ```
   /aidlc --depth comprehensive
   /aidlc --scope bugfix --depth standard
   /aidlc --stage code-generation --depth minimal
   ```
2. **At scope confirmation** - when the engine asks you to confirm the proposed plan, reply with `--depth <level>` instead of just confirming
3. **At any approval gate** — request a different depth level as part of your feedback

The agent is asked to remind you once per session, at its first completion
message, of the current depth (how much detail it writes into each document) and
test strategy (how many tests it writes), and that you can ask to change either
at any approval gate. You can ask at any time, in your own words or with
`/aidlc --depth <level>`.

---

## Specifying Scope Directly

### Explicit scope

```
/aidlc feature
/aidlc bugfix
/aidlc enterprise
```

### Scope with description

```
/aidlc bugfix Fix the login timeout issue
/aidlc poc Build a quick prototype for the search feature
```

### Override scope with utility command

```
/aidlc --scope bugfix
/aidlc --scope enterprise --stage code-generation
```

The `--scope` flag is composable with `--stage`, `--phase`, and `--depth` for jump operations.

### Override depth

```
/aidlc --depth minimal
/aidlc --scope bugfix --depth comprehensive
/aidlc --scope enterprise --depth standard --stage code-generation
```

The `--depth` flag overrides the scope's default depth level. Valid values: `minimal`, `standard`, `comprehensive` (case-insensitive).

### Override test strategy

```
/aidlc --test-strategy minimal
/aidlc --depth standard --test-strategy minimal
```

The `--test-strategy` flag overrides the test strategy independently of depth. See the full explanation in [The 3 Test Strategy Levels](#the-3-test-strategy-levels) below.

---

## The 3 Test Strategy Levels

Test strategy controls **how many tests** are generated and **which test types** are included. It is independent of depth — depth controls artifact detail (documents, diagrams, questions), while test strategy controls test volume only. This separation lets you run a full Standard-depth workflow with Minimal testing when speed matters more than test coverage.

### Minimal — Nyquist model

Inspired by the Nyquist rate from signal processing: the minimum sampling frequency needed to reconstruct a signal. Minimal test strategy generates the minimum tests needed to verify every requirement — no more, no less.

- **1 test per identified requirement** (requirement-driven, not component-driven)
- **Happy-path floor:** every component gets at least 1 happy-path unit test, even if no requirement maps to it
- **Unit tests by default.** A bugfix/security-patch targeted regression may
  use integration or E2E when that is the narrowest level that reproduces the
  defect; unrelated test volume remains Minimal.
- **~5-15 tests total** for a typical project
- Soft guideline — the agent can exceed when safety-critical context demands it

**Best for:** Workshops, training sessions, proofs of concept, quick bugfixes — any context where you want to verify correctness without investing in a full test suite.

### Standard — per-component model

Balanced test coverage that validates boundaries between components.

- **5-8 tests per component**
- **Unit + integration tests** (key boundaries between components)
- E2E, performance, and security tests only if NFR requirements explicitly call for them
- **Test pyramid proportions:** ~75% unit / ~20% integration / ~5% E2E
- Soft guideline

**Best for:** Most features and MVPs — good coverage without over-investing in testing.

### Comprehensive — full coverage model

Thorough test coverage across all test types.

- **10-15 tests per component**
- **All test types:** unit + integration + E2E + performance (if NFRs exist) + security (if NFRs exist)
- **Test pyramid proportions** apply across all types
- Soft guideline

**Best for:** Enterprise features, regulated systems, any context requiring an audit trail of test coverage.

### How test strategy defaults work

Most core scopes inherit test strategy from depth. `classic` therefore uses the
production Standard test floor and `express` uses the requirement-driven Minimal
floor. `workshop` retains its explicit Minimal override at Standard depth for
teaching sessions. You can always override with `--test-strategy`.

### Overriding test strategy

You can change the test strategy at three points:

1. **Via the `--test-strategy` CLI flag** — override at invocation time:
   ```
   /aidlc --test-strategy minimal
   /aidlc --depth standard --test-strategy minimal
   /aidlc --scope bugfix --test-strategy comprehensive
   ```
2. **Mid-workflow** — change test strategy on an active workflow:
   ```
   /aidlc --test-strategy comprehensive
   ```
3. **At any approval gate** — request a different test strategy as part of your feedback

### Common depth + test strategy combinations

| Depth | Test Strategy | Effect | When to use |
|-------|--------------|--------|-------------|
| Standard | Standard | Full artifacts, balanced tests | Feature, classic, and other production scopes |
| Standard | Minimal | Full artifacts, Nyquist tests | Workshops, time-boxed sessions |
| Minimal | Minimal | Lean artifacts, requirement-driven tests | Express, quick bugfixes, patches |
| Comprehensive | Comprehensive | Full everything | Regulated enterprise features |
| Comprehensive | Standard | Full artifacts, balanced tests | Enterprise with pragmatic testing |
| Minimal | Comprehensive | Lean artifacts, thorough tests | Critical bugfix needing confidence |

---

## Choosing the Right Scope

| Situation | Recommended Scope |
|-----------|------------------|
| New feature for a production application | `feature` |
| Greenfield product from scratch | `mvp` or `feature` |
| Quick validation of an approach | `poc` |
| Known bug to fix | `bugfix` |
| Code cleanup without behavior changes | `refactor` |
| New AWS environment or CDK changes | `infra` |
| CVE or security vulnerability response | `security-patch` |
| Regulated feature requiring compliance | `enterprise` |
| V1-style Inception + Construction with minimal ceremony | `classic` |
| Lightweight requirements-to-deploy run | `express` |
| AI-DLC workshop or training lab | `workshop` |

When in doubt, pick the plan by the size of the change. For a small,
well-understood change, start with `express` (or `bugfix` for a known bug) and
add the one stage you want, rather than starting with `feature`, which runs
every stage:

```
/aidlc express --add functional-design <the change>
/aidlc bugfix --add functional-design <what is broken>
```

`--add` puts a stage on this piece of work's plan only and keeps the rest of
the scope as it is, so `express` with Functional Design still runs with no
reviewers, sensors, learnings question, summary confirmation, or plan approval.
Add `domain-design` instead when the change first needs its components named.
On work already under way, `/aidlc --add <stage>` adds a stage that has not
run yet (see `--skip` / `--add` in [CLI Commands](12-cli-commands.md)).
Choose `feature` for a production feature that needs the full lifecycle, and
`classic` for the v1-style Inception and Construction experience without
Ideation or Operation.

---

## Next Steps

- [Interactive Composer](05-1-interactive-composer.md) — generate the `/aidlc` command for any scope, settings and stages
- [Phases and Stages](04-phases-and-stages.md) — what each stage does
- [Agents](06-agents.md) — which agents participate in which scopes
- [Skills and Runner Commands](17-skills.md) — the one-word `/aidlc-<scope>` runners for bugfix, express, feature, mvp, and security-patch
- [CLI Commands](12-cli-commands.md) — full command reference
- [Glossary](glossary.md) — terminology reference
