# Customization

AI-DLC is designed to adapt to your team's needs. This chapter covers settings overrides, scope configuration, stage customization, the status line, and tool permissions.

> **Harness-specific config.** The harness-neutral customizations — scope
> configuration, stage depth, knowledge, and rules — apply on every harness. The
> mechanism-level config in this chapter (`settings.json` / `settings.local.json`,
> the statusline command, `$CLAUDE_PROJECT_DIR`, tool-permission blocks) is
> **Claude Code-specific**. Kiro CLI configures the equivalents in
> `.kiro/settings/cli.json` + its agent config; Kiro IDE uses agent Markdown
> `tools:` and `permissions.rules`. Codex uses `.codex/config.toml`
> + Starlark rules, Cursor in `.cursor/hooks.json` + `.cursor/cli.json`
> (permissions only), opencode in the project-root `opencode.json`, and Copilot
> in `.github/hooks/aidlc.json` (hook wiring) + `~/.copilot/config.json`
> (folder trust) — see
> [Running on Kiro](harnesses/kiro.md),
> [Running on Kiro CLI (V2)](harnesses/kiro.md#kiro-cli-v2),
> [Running on Codex CLI](harnesses/codex-cli.md),
> [AI-DLC on Cursor](harnesses/cursor.md),
> [AI-DLC on opencode](harnesses/opencode.md), and
> [AI-DLC on GitHub Copilot](harnesses/copilot.md) for each harness's surfaces.

---

## Settings Overrides (`settings.local.json`)

The shared `.claude/settings.json` belongs to the project and is committed to version control. AI-DLC refreshes its own hook registrations and command allow entries while keeping your hooks, deny rules, custom `statusLine`, environment, and other settings. Notes explain what was restored or kept; `--force` is not needed for this file. Retired shipped allow entries are not removed automatically. To override settings for your local environment without affecting the team, create a personal overrides file (if `.claude/settings.local.json` already exists, for example because AI-DLC's status line is on for you, add your keys to it instead of copying over it):

```bash
cp .claude/settings.local.json.example .claude/settings.local.json
```

This file is listed in `.gitignore` so your personal changes are never committed. Use it to:

- Override model selection (e.g., switch to a different Opus or Sonnet model ID)
- Set environment variables for your local setup
- Adjust tool permissions for your security requirements

---

## Agent Models and Effort (Tiers)

Shipped agents are authored with a `tier:` (`judgment` | `balanced` | `templated`) that the build projects into each harness's native model/effort keys. With no recorded model policy, judgment and templated agents inherit the session model and effort. Balanced reviewers use Sonnet at medium effort on Claude Code, while Codex and opencode inherit the session model and apply their medium reasoning setting. On Kiro, Cursor, and Copilot all tiers inherit the session model and effort. See [Agent System](../reference/05-agent-system.md) for the full projection table.

The first-run wizard defaults to the `balanced` **preset**, which is distinct
from the reviewer **tier**: it records medium effort for all three groups. On
Kiro IDE, Cursor, and Copilot it records no preset, because agents there keep
your session's model and effort (on Kiro, unless a model or effort is set for
that agent).
Select a preset with `aidlc config models --preset balanced --project --yes`:

| Preset | Deciding | Reviewing | Writing up |
|--------|----------|-----------|------------|
| `thorough` | session effort | `xhigh` | session effort |
| `balanced` | `medium` | `medium` | `medium` |
| `minimal` | `medium` | `medium` | `low` |

Presets set effort only, never model IDs. Per-agent exceptions override group
dials, which override shipped tier defaults. Kiro IDE, Cursor, and Copilot
cannot express these group effort dials; a policy you record there anyway is
kept and reported as unexpressed rather than written as inert keys. Kiro CLI runs each session
on one model, so there a preset sets ONE effort for the whole interactive session
(`minimal` low, `balanced` medium, `thorough` extra-high), saved with the
session model in your personal Kiro settings; see
[Kiro CLI (V2) session model and effort](harnesses/kiro.md#kiro-cli-v2-session-model-and-effort).
Explicit group dials still have no Kiro CLI surface. See
[Model Policy](18-install-and-lifecycle.md#model-policy) for profiles, overrides,
and the upgrade path.

To change ONE agent's effort, run `aidlc config models --agent <name> --effort <low|medium|high|xhigh|max> --project --yes`. To pin its model, use `--model <id>` (a model ID enabled on your install) in place of `--effort`, or pass both. `--effort default` (or `--model default`) removes that one setting of the agent's, so the preset or group applies to it again; the command prints it as the undo of a change. `--local` instead of `--project` keeps the change to yourself. Config records the change in the settings file and rewrites that agent's file from it. Do not edit the `aidlc-*-agent` files by hand where config writes them: `aidlc config models --check` reports a hand edit as drift, and the next `aidlc config` puts the recorded value back. Claude Code, Codex, and opencode take both a model and an effort for one agent (Codex runs `max` as `xhigh`, and opencode runs `xhigh` as `high`). Kiro CLI (V2) takes a model, and an effort only together with a model. Kiro IDE (and Kiro CLI on its v3 engine) takes both a model and an effort for one agent, written into that agent's `.kiro/agents/aidlc-<name>-agent.md` ([One agent on its own model and effort](harnesses/kiro.md#one-agent-on-its-own-model-and-effort)); a preset or group effort changes nothing there. On Cursor and Copilot every agent keeps the session's model and effort, and the command says what it could not apply there. To cap EVERY agent when building your own distribution from source, set a `tier_cap:` in `core/memory/org.md`/`project.md` frontmatter or run the packager with `AIDLC_TIER_CAP=<tier>`. Both are pack-time knobs on `bun scripts/package.ts`, not runtime settings.

---

## Per-Project Default Scope

When every workflow in a project should start at the same scope, set `AWS_AIDLC_DEFAULT_SCOPE` in the `env` block of `.claude/settings.json` (the shipped file already has this set to `classic`, matching the framework's hard-coded fallback — set it to `feature` to run the full lifecycle by default):

```json
{
  "env": {
    "AWS_AIDLC_DEFAULT_SCOPE": "feature"
  }
}
```

The shipped `env` block contains only the AI-DLC scope default. Provider and
model settings remain owned by Claude Code and the user.

With this set, implicit scope resolution uses `feature`. Alternatively, record a project default with `aidlc config flags --default-scope feature --project --yes` (or `--local` for this checkout). The real `AWS_AIDLC_DEFAULT_SCOPE` environment variable wins over the recorded flag; the shipped settings env entry therefore remains authoritative until you change or remove that entry. Once the intent's `aidlc-state.md` exists (under its record dir), its scope is authoritative and changes to the implicit default do not alter an in-flight workflow.

**Precedence (highest to lowest):**

1. Explicit CLI flag: `/aidlc feature` or `/aidlc --scope bugfix` wins.
2. The plan the agent proposes for freeform text: `/aidlc fix the login bug` is still proposed `bugfix`, and so is `/aidlc-init "fix the login bug"`. Users can override the proposed plan at the existing confirmation prompt.
3. The real `AWS_AIDLC_DEFAULT_SCOPE` environment variable, including the value supplied by `.claude/settings.json`.
4. The recorded `aidlc config flags --default-scope` value (local settings override shared project settings).
5. `classic` - the framework fallback used by unmatched-freeform resolution
   and direct `intent-create` calls without `--scope`. `/aidlc-init` with a
   description and no `--scope` shows the same plan offer as `/aidlc` instead.

**Valid values:** `enterprise`, `feature`, `mvp`, `poc`, `bugfix`, `refactor`, `infra`, `security-patch`, `classic`, `workshop`, `express`. An invalid value errors at invocation time with a clear message. Teams can define additional scopes by dropping a `.claude/scopes/aidlc-<name>.md` file and tagging the member stages' `scopes:` lists — see [Contributing: Adding a Scope](../reference/11-contributing.md#adding-a-scope). Teams can also define additional agents in `.claude/agents/` — see [Contributing: Adding an Agent](../reference/11-contributing.md#adding-an-agent).

**Verifying the config:** run `/aidlc --doctor` to confirm the configured default scope is valid (environment and recorded defaults share this check). With the shipped value, its verbose list includes:

```text
  ok    AWS_AIDLC_DEFAULT_SCOPE=classic (valid)
```

`aidlc doctor` in a terminal outside Claude Code does not get the `env` block from `.claude/settings.json`, so there it shows this line only when your shell sets `AWS_AIDLC_DEFAULT_SCOPE` or a default is recorded with `aidlc config flags --default-scope`. The scope a piece of work runs on shows on the `Scope:` line of `/aidlc --status`.

Why only scope and not depth or test-strategy? Each scope declares a depth, and test strategy inherits that depth unless the scope overrides it. `classic` therefore starts at Standard/Standard, `workshop` at Standard/Minimal, and `express` at Minimal/Minimal. If you need to override either, pass `--depth` or `--test-strategy` on the CLI.

**Sensitive values:** `.claude/settings.json` is committed to version control. Don't put secrets, credentials, or personal overrides here — use `.claude/settings.local.json` (gitignored) for anything sensitive.

---

## Scope Configuration

Scopes control which stages execute and at what depth and test strategy. AI-DLC provides 11 named scopes; the full table (EXECUTE/total stage counts, default depth, test strategy, and use case for each) is the single source in [Scopes, Depth, and Test Strategy § The 11 Core Scopes](05-scopes-and-depth.md#the-11-core-scopes). This section covers *configuring* and overriding them.

### Choosing a scope

Specify explicitly or let the agent propose one from your words:

```
/aidlc enterprise       # Explicit scope
/aidlc Build a payments API  # The agent proposes a plan, or offers to tailor one
/aidlc Fix the login bug     # The agent proposes "bugfix"; you confirm
```

### Overriding at runtime

You can override scope at any time during a workflow:

- **At any approval gate**: request a different scope or depth
- **Via utility command**: `/aidlc --scope enterprise` changes the active scope
- **Stage inclusion**: at approval gates in Ideation and Inception, you can add a previously skipped stage back into the workflow

---

## Intent Configuration

The ten intent settings are `depth`, `test-strategy`, `review`,
`review-granularity`, `guard-policy`, `sensors`, `learnings`,
`summary-confirmation`, `plan-approval`, and `collaborators`, in that order. Three more keys, `guard.review-freeze`,
`guard.state-transition`, and `guard.reviewer-scope`, switch one guard off or
back on for a single piece of work, and `guard.plan-approval` is another name
for `plan-approval`. The CLI routes share one atomic setter,
`config-change`. A typed `/aidlc` line with settings is recorded whole by the
human-turn hook, which applies nothing; the agent runs that setter for the line
once, and it validates and applies every setting on the line in one transaction.
Mix the settings in one command rather than chaining separate updates:

```
/aidlc --depth standard --test-strategy minimal --review advisory --guard-policy relaxed --sensors off --learnings on --summary-confirmation off
/aidlc config set guard-policy strict --sensors on --learnings on
/aidlc --scope bugfix --review none --guard-policy relaxed --sensors off
```

The native equivalent is `aidlc engine config set <key> <value>` followed by
the remaining `--key value` flags. `config get <key>` accepts all fourteen keys,
and `config list` (optionally `--json`) returns all fourteen, including effective
values and sources for Guard Policy, the switchable fences, and the ceremonies
(`guard.plan-approval` is another name for `plan-approval` and reads the same):

```
/aidlc config get guard-policy
/aidlc config get plan-approval
/aidlc config get summary-confirmation
/aidlc config list --json
```

Typed `config set`, `get`, and `list` requests execute during dispatch and
return the command's actual output before the turn finishes. A refused setting
returns its error; successful settings do not advance the workflow. A guard
lowered on a typed `/aidlc` line goes through the same setter, run by the agent
once per line; the hook applies nothing.

The additional read-only `guard.human-presence` lookup reports `on (default)` or `off (env AIDLC_SKIP_HUMAN_PRESENCE_GUARD)`; it is not a per-work setting and is not included in `config list`.

`config-change` accepts only those setting flags and `--intent`, `--space`,
`--project-dir` selectors, with at least one setting required. For example:

```bash
bun .claude/tools/aidlc-utility.ts config-change --guard-policy relaxed --sensors off --intent login-fix --space platform --project-dir /work/shop
```

The typed forms `/aidlc config set guard-policy relaxed --intent <name> --space <name>`
and `/aidlc --guard-policy relaxed --intent <name> --space <name> ...` name the
intent and space the agent's setter applies the switch to.
The trailing `...` in the flags form stands for an optional task description.
A nonexistent named intent is refused. Without a state file, every setting on
the line (Guard Policy, plan approval, a fence switch, the ceremonies,
collaborators, depth, test strategy and review) is kept for the piece of work
this chat starts next, and the agent says so in one line. Typed in a Claude
Code chat before any work existed, `/aidlc --test-strategy minimal` got:

```text
Test strategy will be minimal for the piece of work you start now (set by you).
```

Selectors target the same intent for state, memory policy, and audit without
switching the active cursors. All supplied values are validated before mutation;
invalid values or unknown flags refuse the whole update, naming the offending
flag. A memory-enforced strict policy refuses an explicit `relaxed` or `off`
Guard Policy setting together with every companion setting and scope change.
Explicit strict and unrelated settings remain allowed. One lock covers the state read, shared
applier, complete audit batch, and single state write; an audit failure leaves
state untouched. `Last Updated` changes only for a real stored change, including
a provenance change. Repeating the same stored choice is a no-op.

Scope changes accept the same flags and use the same applier. A
same-as-current scope still applies supplied settings. Scope-owned Guard Policy
follows a stricter new default; a lower new default follows only when you asked
for the scope change, and otherwise the current value stays and the output says
so in one line. Ceremony rows still track the new scope defaults. Explicit
overrides (`set by you` or `set by a command`) and absent legacy rows are
preserved. Memory continues to control the effective policy. Explicit flags
record explicit provenance and obey
the same lowering requirement as `config-change`. A review level equal to the
new scope's own level clears the `Review Override` field to an empty string, so
stage declarations and that scope's review cap apply; any other level replaces
the cap for this piece of work.

### Ceremony Switches

Scopes own five independent ceremony defaults. Each accepts `on` or `off`.
Every shipped scope now declares all five explicitly rather than relying on a
default; a scope file that omits one still falls back to `on`. Classic sets
sensors, learnings, and plan approval to `on` and summary confirmation to `off`.
Bugfix sets learnings and summary confirmation to `off` and keeps sensors and
plan approval `on`. Express turns the first four off; poc also turns plan
approval off. `collaborators` is the exception to the on-default: it ships on
only on `enterprise` and off on every other scope, so a first run is lean and a
team re-enables collaborators deliberately.

| Scope key | Per-intent flag | Global kill switch | What off removes |
|-----------|-----------------|--------------------|------------------|
| `sensors` | `/aidlc --sensors on\|off` | `AIDLC_DISABLE_SENSORS=1` | Sensor runs and their gate checks |
| `learnings` | `/aidlc --learnings on\|off` | `AIDLC_DISABLE_LEARNINGS=1` | Stage learnings read/write ritual |
| `summary_confirmation` | `/aidlc --summary-confirmation on\|off` | `AIDLC_DISABLE_SUMMARY_CONFIRMATION=1` | The separate pre-output summary-confirmation checkpoint |
| `plan_approval` | `/aidlc --plan-approval on\|off` | `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1` | The stop that asks you to approve each code plan before it is built ([Plan approval](#plan-approval)) |
| `collaborators` | `/aidlc --collaborators on\|off` | `AIDLC_DISABLE_COLLABORATORS=1` | A stage's support agents: off runs every stage lead-only (no blind spokes, mob round, or pipeline support link); the reviewer is unaffected |

Precedence is global kill switch (`1`) → valid intent field → scope default →
`on`. Kill switches can also be recorded with `aidlc config flags --bypass <NAME>`.
New intents store `Sensors`, `Learnings`, `Summary Confirmation`,
`Plan Approval`, and `Collaborators` after `Guard Policy` in `aidlc-state.md`, each with a source
label such as `on (from scope classic)`. For a plan composed for this piece of work, `--status` shows that label as `(from the approved plan)`; the state file keeps the scope. The label reads `set by you` when the
record shows you asked for it: you typed the switch as a flag on your own line
(with the settings typed beside it), you ran the command at your own terminal,
or you asked in your own words and the agent named the message you asked in
with the setter (`--message <id>`), which the engine proves is yours, from this
chat and not used up by a later decision. Your whole message goes on the audit
row. A setting the agent runs
on its own after a reply that never asked for it ("looks good, carry on") still
takes effect, and reads `set by a command`. Sensors, learnings or summary confirmation you type with a request
(`/aidlc --learnings on build the export`), or before any work exists, also
read `set by you` on the work that request creates. So does plan approval or a
Guard Policy the command that starts new work carries once you have asked for it
in that chat: the engine puts your words behind the flag rather than the command.
A flag the agent adds on its own, with no message of yours behind it, is made by
a command the agent or a script runs and reads `set by a command`. A change to work already under way records `CEREMONY_SET`
either way; a flag on the command that starts new work is stored in the new
state file without one. Turning summary
confirmation or plan approval off for work already under way needs your own
turn: run by the agent, it is refused with a message asking you to type it. On a Kiro IDE build that gives hooks no message text, typing it cannot work, so the refusal asks you to update Kiro IDE ([Kiro guide](harnesses/kiro.md#whats-different-on-kiro)). `/aidlc --status` shows the effective value and source.
Changing scope updates scope-sourced settings while keeping your overrides;
an absent or malformed field falls back to the scope instead of blocking the run.
Turning summary confirmation on, by a setting or a scope change, applies to work
that runs after it: a stage waiting at its gate, or Unit work already finished,
is not asked for a summary it never had.

The composer proposes these five, plus the scope's `review_cap`, at the compose
gate, and you can change any of them before approving. Plan approval is the
one the composer never turns off itself: say "skip plan approval for this work"
at the gate and the work is created with it off, set by you. The values apply to this piece of work only, stock
plan or custom; a plan you save as a scope stores them in its frontmatter, so
every new intent on it starts with them. A kill switch still
wins: the gate marks an `on` value it forces off, and mid-workflow the agent
says in one line that the switch has to be removed outside it, without looking
for where it is set.

Apart from plan approval, which is the approval it names, these switches do
not remove approval gates, human-turn authority, audit, or team cross-unit
write protection. Classic turns off
walking-skeleton ceremony and caps gated-flow reviews at advisory; explicit autonomy retains
the single pre-merge review.

An isolated `--single` attempt uses its selected scope's policy rather than
the main intent's ceremony overrides. That scope is recorded on the synthetic
stage-start event and remains fixed through completion; resume with a different
scope is refused. Legacy isolated starts without a recorded scope retain
summary confirmation and do not enforce this scope comparison.

### Review granularity

By default every reviewer-bearing stage gets its own agent review pass before
its approval gate (`review-granularity: stage`). Setting it to `phase` defers
the Ideation and Inception reviews and runs them grouped instead: each
reviewer's deferred reviews run together at that reviewer's last in-plan stage
of the phase, covering all of its stages' artifacts in one pass. On the `mvp`
scope that turns eight review dispatches into three (one in Ideation, two in
Inception — one per reviewer). Construction reviews are per-Unit and entangled
with convergence checkpoints and loop-back, so they always run per stage, and
`--single` isolated runs are unaffected.

Enable it per piece of work, or as a team default in a custom scope:

```
/aidlc config set review-granularity phase
```

Typed on work already under way it applies from the next stage on; typed
before any work exists it is kept and applied to the work this chat starts
next, like any other setting.

```yaml
# a custom scope's frontmatter
review_granularity: phase
```

What changes and what does not:

- **Human approval gates are untouched.** Every stage still ends at its gate,
  and a deferred stage's gate says once, in plain words, that its review comes
  later in the phase. All grouped findings reach you at the anchor stage's
  gate, named per stage, each with the way back to its stage.
- **The engine enforces the grouping.** A per-stage review dispatched at a
  deferred stage anyway (a stage file still names its reviewer) is refused by
  the engine with the anchor named, so the saving does not depend on how
  closely an agent follows the absent reviewer block. A review you ask for in
  your own words still runs any time.
- **Receipts stay per stage.** The grouped pass records each covered stage's
  own review receipt, so write-freeze, staleness, and recovery behave exactly
  as per-stage reviews do. Editing a reviewed artifact later invalidates that
  stage's receipt, not the whole phase's.
- **The review level still applies.** `review_cap` and `--review` decide
  whether and how strongly reviews run; granularity only decides where. A
  scope with `review_cap: none` (such as `express`) stays reviewless either way.

**When to use `phase`:** cost- and speed-sensitive work on smaller scopes —
workshops, POCs, MVPs — where fewer, broader review passes are worth the
trade. Reviewing a phase's artifacts together also gives the reviewer
cross-artifact context (a story that drops a requirement, a design that drifts
from the contract). **The trade-off:** a defect in an early artifact is caught
at the end of the phase instead of at that stage's gate, after later artifacts
were built on it; the fix is the normal backward jump and forward replay, which
reuses unaffected artifacts, but it costs more than catching it early. Keep
`stage` for larger scopes or work whose requirements are still moving.

One boundary to know: skipping the anchor stage, or switching back to `stage`
before the anchor has run, drops that phase's deferred agent reviews — the
stages' human-approved gates stand, exactly as skipping a reviewed stage does
today, and you can still ask for a review of any stage in plain words at any
time.

Each review request and verdict is also logged to a per-clone
`audit/review-metrics-<host>-<clone>.jsonl` in the intent's record (timestamp,
stage, granularity, iteration, verdict, findings counts), so the two modes can
be compared on real runs.

### Plan approval

Before code generation builds from a code plan, AI-DLC asks you to approve that
plan. The `plan_approval` ceremony decides whether it asks on this piece of work.

- **On** (every shipped scope except express and poc): each plan is shown with
  its summary and path, with **Approve Plan**, **Request Changes**, and **I'll
  edit the files**, and nothing is built until you answer.
- **Off** (express and poc): once the plan is written you see one line, and the
  build starts:

  > Plan written: aidlc/spaces/default/intents/260820-checkout/construction/code-generation/code-generation-plan.md. Plan approval (you approve each code plan before it is built) is off for this piece of work (from scope poc). Starting code generation now. You can ask me to go over the plan at any time.

  The audit trail gets a `PLAN_APPROVAL_SKIPPED` row carrying the fingerprint of
  the plan that was built, and the questions file reads
  `[Answer]: Plan approval off`. Nothing records that you approved it.

**Review the plan first.** With plan approval off, the line that names each
plan says you can ask to go over it at any time, and the build starts; ask in
your own words, and that plan is shown for approval while the build waits. The setting stays off: the next plan builds
without asking. If the plan is already being built when you ask, that build
finishes, then its plan is shown beside what was built, and nothing else starts
until you answer. Approving keeps what was built; changes you ask for come back
at that Unit's approval gate, where **Request Changes** sends it back with your
words.

**Only you turn it off.** Say so in your own words ("skip plan approval for
this work") and the agent turns it off, or type `/aidlc --plan-approval off` or
`/aidlc config set plan-approval off` and the agent runs the setter. Either
way it applies to this piece of work and records a `CEREMONY_SET` row; a plan already waiting for
your answer then builds. A question or remark that mentions plan approval
changes nothing. Before the work exists, at the compose gate or the scope
confirmation, your words answer that request: the piece of work created from it
starts with plan approval off, set by you. Said before you describe the work, they answer the next
request you make, or, where other work is here and you pick it up instead, they
apply to that work and you hear so once. Work created from any other request keeps its scope's value,
and typing `/aidlc --plan-approval on` first takes the words back. The agent never turns it off on its own and never
suggests it: run with no reply from you since the last decision, its setter is refused. Turning it
on (`/aidlc --plan-approval on`) works from anywhere, the agent included, and
applies to every plan whose build has not started, so a plan just written with
plan approval off is shown for approval before its build begins. `guard.plan-approval` is another name for the same
switch: `/aidlc config set guard.plan-approval off` turns plan approval off and
writes no `Guards Off` line.

**Edited plans.** Whether a plan edited after you approved it is asked about
again is Guard Policy's call, not this setting's: `strict` asks again, `relaxed`
and `off` continue with one line (see [Guard Policy](#guard-policy)).

**What keeps it on, and what turns it off everywhere.**

- A memory `## Guard Policy` section with `Mode: strict` (in `org.md`,
  `team.md`, or `project.md`) keeps plan approval on for everyone on the repo,
  express and poc included. Turning it off is refused with a sentence naming
  that file (typed with a request for new work, the work starts with it on and
  that sentence is said once), and `/aidlc --status` shows
  `Plan Approval: on (guard policy strict (from project.md))`.
- The machine switch `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1` turns plan approval
  off for every piece of work on that machine, and it wins over the memory
  lock. It counts when the harness was launched with it (the session-start
  hook records it for that session), when it is recorded with
  `aidlc config flags --bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD`, or when no
  harness session is recorded in the project (CI, a plain CLI run). A command
  that sets it for itself inside a session is read as if it were unset. Each
  plan built that way is recorded as skipped, with `Source` naming the
  switch.

**Changing scope** follows the new scope's value: moving from feature to express
turns plan approval off, and from express to feature turns it on. A value you
set yourself for this piece of work stays, and the memory lock still wins. This
differs from Guard Policy, where a lower scope default follows only when you
asked for the scope change yourself, and otherwise the stricter value stays.

**Team mode.** Each Unit's plan is approved by that Unit's owner, in their own
checkout. With plan approval off it is built there without asking, and the
team merge accepts the skipped record in place of an approval.

**Kiro IDE.** A Kiro IDE build that passes hooks no message text cannot hear
a request to review the plan, so every plan is still shown for
approval there, and one line says that updating Kiro IDE lets plans build
without asking.

`/aidlc --status`, `/aidlc config get plan-approval`, and `/aidlc config list`
show the effective value and where it came from, for example
`Plan Approval: off (from scope poc)`.

### Guard Policy

Guard Policy is one setting with three values, `strict`, `relaxed`, and `off`. It decides how far the framework's guards stand aside for the piece of work you are on. It covers two things: what happens when something you already approved turns out to have changed underneath, and how hard the five fences hold against work nobody asked for.

**When an approved input changed.** A reviewed document was edited after its review, or an output was saved without the current summary confirmation.

- `strict` reopens the approval. The run stops with one plain sentence naming what changed and asks you again. When your confirmation is current and only a document the agent saved before it has not been saved again, and nothing has reviewed it yet, the agent saves it again first and asks you only if that does not clear it.
- `relaxed` and `off` keep going. The change is recorded once in the audit trail as a `CHANGE_ACCEPTED` row, you hear one line about it, and the run continues. Nothing is deleted: the approval and its evidence stay exactly as they were.

Other code moving after you approved a code plan (a `git pull`, another Unit landing) never asks again, on any value, with one exception below: approving a plan is about the plan and its test instructions. The build continues, you hear which files moved (for example `2 files changed since this plan was approved: src/api.ts, src/db.ts. Building auth now.`), and a `CHANGE_ACCEPTED` row records it. An AI-DLC update you took is not your change: its files are never named, and when they are all that moved, nothing is said or recorded and a build of Units in parallel starts without asking you to commit them. In a build of Units in parallel, neither is a file Git ignores and does not track (a `.env`): when AI-DLC can tell that only such files and AI-DLC's own moved, nothing is said.

The exception is a build of Units in parallel under `strict`. A change in the project after Code Generation started that is not a Unit's own landing, an AI-DLC update or a file Git ignores and does not track (your edit or commit, a `git pull`) stops the next Unit from landing; under `relaxed` and `off` the Unit lands with the change kept, and one line says so. If the change came after you approved the plan, `strict` also asks you to approve the plan again before the Units are set up, and approving again does not lift the stop at the landing. To go on, undo the change and tell the agent to carry on, or set Guard Policy `relaxed` for this piece of work (`/aidlc --guard-policy relaxed`) and the Unit lands with it kept. Where your team locked `strict` in memory, that switch is refused with a line naming the file, so undoing the change is the way on there. On a teammate's machine or a fresh clone, AI-DLC may be missing its own snapshot of your project (it takes one before Code Generation starts and as each Unit lands, and keeps it on the machine that took it), and then it cannot always tell whether anything else changed. That never stops a Unit from landing or Code Generation from being approved, on any Guard Policy value: one line says when it carried on without that check. Nor does it ask you to approve a plan again there: it reads what the last Unit's landing left from that landing's commit and asks only when your own files changed since, and where nothing can tell (the first batch, or a clone without that commit) it builds as a build that is not in parallel does.

**How hard the fences hold.** `strict` leaves all five fences up. `relaxed` lowers plan re-approval and review freeze. `off` lowers those two plus state transition and reviewer read scope. No value lowers human presence or claimed-checkout Unit write ownership. A lowered fence still writes an audit row every time it lets something through. No value softens your team's blocking checks either: a check set to `blocking` stops its gate or Unit checkpoint under `strict`, `relaxed` and `off` alike, and only your Override there, or switching the checks off for the piece of work, lets the work past it.

**When the plan itself changes after approval.** For the same Unit or stage target and attempt, edits to the plan, test instructions, or Testing Contract continue without mandatory reapproval under `relaxed` or `off`. Under `strict` those edits reopen approval: the edited plan is asked about again. Either way you see one line saying what changed, such as "Your approved plan changed before the build: step 4 now says ... instead of ...", and the agent asks whether to go back to the plan you approved. Once the build has started the same line says the build is going ahead and offers to build the approved plan instead. Saying yes, or asking for it in your own words in any chat (also after `/aidlc`), puts back the plan, test instructions, and approval you gave, and the build that follows is the approved plan's. This is Guard Policy's call alone; the [plan approval](#plan-approval) setting decides only whether a plan is asked about in the first place. The same rule covers updates after Testing Posture, scope, test strategy, or project type changes within the same intent, target, and attempt: refresh the contract and instructions as needed, and continue while the fence stays lowered. One exception under `strict`: a Testing Posture change made after the build's review, such as a testing practice you keep at the learnings step, does not reopen approval for that build; it applies from the next plan. The effective fence setting decides; `/aidlc --status` shows it. You can still ask to review the plan again.

Initial Plan Approval (while [plan approval](#plan-approval) is on) and other gates remain required. A lowered fence does not mean the edited content was approved: your original answer and approval evidence remain a record of what you actually approved. No reviewer's verdict is changed, no evidence is deleted, and an agent can never answer for you.

AI-DLC asks for Plan Approval itself: it shows the plan's summary and path with **Approve Plan**, **Request Changes**, and **I'll edit the files**. When files in the workspace already changed since Code Generation started, or since the previous plan was approved (an agent that ran ahead of the plan, or your own edits), the summary ends with one line naming them: "Already changed before you approved: src/app/page.tsx." The files a plan approved since then names are its own build and are not listed, and neither are AI-DLC's own files that an AI-DLC update changed, nor files exactly as the remote branch your branch tracks holds them after a `git pull` (a teammate's commit, a checkout as it was cloned, or a change of the build's already pushed there). In work with several repositories, one more line under the summary names the repositories the plan names files in ("Names files in api and web."), however long the summary's own lines are; a path counts for a repository when it starts with the repository's name (`api/src/routes.ts`). The agent records the choice you make, from any chat on this piece of work that has shown you the question, with your exact words beside it; in a new chat it shows you the question first, once. Once your approval is committed and pushed, a teammate's clone or your second laptop carrying on the same work builds that plan without asking again, and your answer stays in the questions file; a plan changed there, or a redo of Code Generation, is asked about. "Approve, but add a test for the empty cart" is an approval plus an instruction: the agent adds it to the plan and the approval covers the plan as it stands then. You can also edit the plan or write your answer in `code-generation-questions.md`, then tell the agent you are done. It does not add a reapproval stop for content changes that a lowered plan-approval fence permits.

Existing delegated workers follow their verified parent intent's live
plan-approval setting. Lowering or raising it applies on their next check;
you do not need to recreate workers to apply that setting.

#### Defaults per scope

| Scope | Default |
|-------|---------|
| enterprise | strict |
| poc, express, classic, bugfix, feature, mvp, refactor, workshop, security-patch, infra | off |

`bugfix`, `classic`, `express`, `feature`, `infra`, `mvp`, `poc`, `refactor`, `security-patch`, and `workshop` ship with `off`. Because `classic` is the implicit default scope, work that names no scope starts with `off` too. On `enterprise`, `off` is something you ask for. A composed plan writes no scope file: a matched plan carries its stock scope's default or a stricter value you asked for, and a custom plan runs on a stock scope whose default is the value you approved at its gate, or lower. A plan you save as a scope stores its value as `guard_policy: <value>`.

Intent creation reads Guard Policy from the scope the plan runs on. The conductor passes `--guard-policy` for `strict` or `relaxed`, which raises a lower scope default, and never for `off`. If you lower a matched plan's Guard Policy at the compose gate, it becomes a custom plan on a stock scope that carries that value; if you raise it, the plan stays matched. Either way the intent takes the value at creation. The composer never changes an in-flight intent's value.

#### The three places to set it

1. **The scope file.** `guard_policy: strict | relaxed | off` in `scopes/aidlc-<name>.md` is the value every new intent on that scope starts with. Every shipped scope declares it; a scope file that declares none starts off, like every shipped scope but `enterprise`, so a plugin or composed scope that wants strict says `guard_policy: strict`.
2. **Memory.** A `## Guard Policy` section with one line, `Mode: strict`, in `aidlc/spaces/<space>/memory/org.md`, `team.md`, or `project.md` holds strict for everyone on the repo. It wins over the scope default and per-intent values, and it keeps [plan approval](#plan-approval) on. An explicit `--guard-policy relaxed`, `--guard-policy off`, `/aidlc config set guard.<fence> off`, or turning plan approval off is refused with a sentence naming the memory file, and none of the command's companion settings or scope change is applied. Typed with a request for new work, a lower Guard Policy or plan approval off is left off instead: the work starts at strict with the other settings typed with it, and that sentence is said once. Turning a fence `on` remains allowed. `Mode: relaxed` or `Mode: off` sets the policy for every piece of work whose value came from its scope (status shows it, for example `Guard Policy: off (from team.md)`), with the narrowest layer that declares one winning (`project.md`, then `team.md`, then `org.md`); a value you set for one piece of work keeps it, and a `Mode: strict` in any layer still wins over everything. An empty section changes nothing; any other value is a validation error naming the file and the three allowed values.
3. **The intent.** When you type `/aidlc --guard-policy relaxed|off`, `/aidlc config set guard-policy relaxed|off`, or the confirmation words `guard policy relaxed|off`, the agent runs the setter on the selected piece of work in the same turn, which records the audit row (`/aidlc --status` shows it as `Guard Policy: relaxed (set by you)`). A typed command that includes other intent settings validates every value first and applies all of them under the same lock; a malformed command or invalid companion changes nothing. After a typed switch the conductor runs `next` and relays the stand-aside line or the `AIDLC Guard Policy: ...` hook context on harnesses that inject it. A plain-words request ("stop asking me to re-approve when files change", "be strict about changes") is carried out by the conductor: it runs `config-change --guard-policy <strict|relaxed|off>` with the value you asked for, which lowers when a reply from you is on record since the last decision, prints its output verbatim, and stops. If this Kiro IDE build delivers no prompt text, active work cannot be lowered: update Kiro IDE or start new work from a lower-default scope. Changing scope can raise a scope-owned policy automatically. A lower scope default follows when you asked for the scope change; any other scope change leaves the stricter value in place and says so in one line. Naming a scope's own default at creation records the scope's value. A sole retired `Change Control: relaxed|off` field is normalized automatically without changing its value or writing a policy audit row.

#### Where the value lives

The resolved value is written to the intent's `aidlc-state.md` at creation as `- **Guard Policy**: <value> (from scope <name>)`, rewritten by the flag, typed confirmation words, or a plain-words request the conductor carries out through the setter, and read by value only. Because the state file is committed with the intent, the value survives sessions and teammates see the same one; a memory edit that changes the effective value for a running intent is recorded as a `GUARD_POLICY_SET` row naming the memory file the next time a governed check runs. An intent created before this field existed stays `strict (not set)` until you set it, unless a memory file declares `relaxed` or `off`, which applies to it too; an invalid field is unavailable until `/aidlc --guard-policy` with one of the three values repairs it. The next intent starts from its scope's default again.

If a state file carries both `Guard Policy` and the retired `Change Control` with
different policy words (a teammate on a release before the rename can leave both,
since the state file travels by git), the next `next` keeps one of them and writes
it as the only line: the one the audit trail shows was set last, else the one you
set yourself, else the one the scope starts with, else the stricter. It records a
`GUARD_POLICY_SET` row with `Source: command` and a `Settled` field naming both
lines, and asks nothing. When it kept your own last choice it says nothing; when
the record could not tell, it says once which it kept, for example:

> This work had two settings for how closely AI-DLC checks changes, and they disagreed. The record does not say which was set last, so AI-DLC keeps the stricter one: it checks everything. You can change it any time.

Until then status shows `strict (from conflicting state lines)`. A team that holds
strict in memory keeps strict, and the two lines stay as they are. If both agree,
the `Guard Policy` line is used. Any write of the policy line removes the retired
line, leaving one setting.

#### This setting used to be called Change Control

Every old spelling still works in this release and is removed in the next minor version: the scope key `change_control`, the state field `Change Control`, the memory heading `## Change Control`, the flag `--change-control`, and the config key `change-control`. Typing the retired flag or config key prints one line naming the new spellings; a retired scope key or memory heading is read without comment. Nothing writes an old name again: any write of the policy line removes the retired `Change Control` line, whether it was the only line or appeared beside `Guard Policy`. The `CHANGE_CONTROL_SET` audit event stays readable in older ledgers; new rows are `GUARD_POLICY_SET`.

A piece of work that carries only the retired `Change Control: relaxed` or `Change Control: off` line is renamed at your next message: AI-DLC keeps the value, writes the line as `Guard Policy`, and writes no policy audit row. Where that rename has not happened, every `/aidlc` run carries a notice in the directive's `change_notices`, and displaying it does not rewrite the line. For example: `This work still has an old setting that lets AI-DLC skip some of its checks (it asks you to confirm less often). Do you want to keep that, or have AI-DLC check everything again? I'll ask again until you choose.` Type `/aidlc config set guard-policy relaxed` or `guard policy relaxed` and the agent's setter keeps that value and rewrites the line as `Guard Policy`, or request strict to have the conductor raise the fences through the setter; either write stops the notice. A retired strict line alone gets no notice and is rewritten the next time any Guard Policy setting is written.

### The five fences

A fence is a guard that refuses an action nothing asked for: no step the workflow is currently running calls for it. Three fences can be switched off for one piece of work and switched back on. The plan approval fence follows the [plan approval](#plan-approval) setting instead, and Guard Policy decides whether an edited plan is asked about again. Human presence is the key holder and has no per-work switch.

| Fence | What it refuses | Per-work switch | Machine-wide kill switch |
|-------|-----------------|------------|--------------------------|
| Plan approval | code before its plan is approved, or with plan approval off, before the engine records that it builds without asking | none: `guard.plan-approval` is another name for the [plan approval](#plan-approval) setting | `AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1` (turns plan approval off) |
| Review freeze | edits to reviewed content after a review receipt | `guard.review-freeze` | `AIDLC_DISABLE_REVIEW_FREEZE_HOOK=1` |
| State transition | direct lifecycle commands in place of the workflow's own | `guard.state-transition` | none |
| Reviewer read scope | a dispatched reviewer reading or searching sibling Unit content | `guard.reviewer-scope` | `AIDLC_DISABLE_REVIEWER_SCOPE_HOOK=1` |
| Human presence | an approval or an answer with no real human turn behind it | none: the key holder has no in-band switch | `AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1` |

```
/aidlc config set guard.review-freeze off
/aidlc config set guard.review-freeze on
```

Lowering a fence or the policy word is the person's call. Ask in your own words and the agent runs the setter (asking for the guards as a whole to be off, such as "turn the guards off", sets Guard Policy `off`), or type `/aidlc config set guard.<fence> off`, `/aidlc --guard-policy relaxed|off`, or the confirmation words `guard policy relaxed|off`, choosing one value. The agent's setter applies a typed switch to the piece of work selected by `--intent <name>` and `--space <name>`, or by the chat's workflow selection when those selectors are omitted, and writes the state and audit row. It reports `AIDLC Guard Policy: ...` as hook context on harnesses that inject it. A nonexistent named intent is refused. A Guard Policy `relaxed` or `off` switch typed before the work exists is for the piece of work this chat starts next (`Guard Policy relaxed for the piece of work you start now (set by you).`). Typed in the same message as a request, it goes with that request (`Guard Policy relaxed for the work you are asking for (set by you).`): new work takes it when it is created, and if you choose to continue the open work instead, it is applied there; the message alone never changes the open work. A fence switch such as `/aidlc --guard.review-freeze off fix the parser` works the same way (`The review freeze check is off for the work you are asking for (set by you).`). The one exception is while the code plan question is open and you are not editing the plan files: then a setting typed with words (`/aidlc --guard-policy off approve the plan`, or `strict` with your choice) is for this work, and the words are your reply to that question. Words after an unquoted `--` still describe new work. Plan approval `off`, a fence switch, and every other setting typed before the work exists (the ceremonies, collaborators, depth, test strategy and review) are kept the same way, for the piece of work this chat starts next. An unrelated reply opens nothing.

The CLI setters lower only when a reply from you has arrived since the last decision, and perform no switch-authority session lookup. A setting you ask for in the same message as an approval rides that approval: "approve, and turn plan approval off" turns it off and approves in one step. "Approve the plan, and run Construction on its own from here" also does both. The setting holds in either order, at any question: the agent can record your answer first (an approval, or your answer to the summary, the code plan or a Construction question) and then the setting, while it is still on that reply. A message of yours that already gave an approval or another decision does not also change a setting later, once you have sent another message, a check has stopped the agent, or the next question is up, so an agent cannot turn one of your checks off on your earlier "Approve"; ask for it in a message of its own and it is done at once. Once a code plan is written for you to approve, plan approval goes off only on a message you send after its question is shown: if you asked before that, that plan is asked about once, with one line saying why, and saying so again turns it off. The answer you give the agent's own question in that message leaves it standing too (the option you pick when the agent offers a change is your request for it); any other decision recorded after your message uses it up, and an approval always needs its own reply. Hooks run on Windows too, so the typed switch works on every harness that forwards the prompt. An already-off fence or an identical policy word already marked `set by you` needs no key because the CLI update is a no-op.

When a guard question offers "turn the check off for this piece of work", choosing it is enough: the agent turns it off for you and tells you once, in the line the switch prints, that it is off for this piece of work and that you can turn it back on any time. On Codex the skill is `$aidlc`.

What counts as typing the switch: a message that begins with `/aidlc` (or `$aidlc`, or `aidlc`) and carries the flags first, such as `/aidlc --guard-policy relaxed`, `/aidlc --guard-policy off --guard.state-transition off`, or `/aidlc --guard-policy relaxed build the auth service` (the description follows the flags and is not read); `config set guard-policy relaxed|off` or `config set guard.<fence> off` after the same command head, optionally followed by other settings (`--depth minimal --sensors off`) and `--intent <name>` and `--space <name>` pairs; or the confirmation words `guard policy relaxed|off` on their own. An unknown flag or invalid value refuses the whole line, naming it. Case and a trailing period do not matter. A question or remark that mentions a switch is not a switch: `/aidlc why was config set guard.plan-approval off suggested?` changes nothing, and neither does a flag placed after the description.

Direct `intent create --guard-policy relaxed|off` from chat is refused when the value is below the selected scope's default (`relaxed` on an `off` scope is a raise and applies): create the piece of work, and the agent runs the setter when you ask for the lower value. A value you typed before the work existed, or with the new work, is recorded as `set by you` for the work you asked for. Direct `scope change --guard-policy relaxed|off` follows the same lowering rule as `config-change`; a lower scope default applies when the person asked for the scope change; any other scope change keeps the running workflow's stricter value and says so in one line. `AIDLC_UNATTENDED=1` suppresses prompt-time application and refuses CLI lowering. After memory-strict and unattended checks, a CLI setter lowers without the person's prompt only when you typed it at your own terminal (your own act), or when `fenceKeyBypassed` recognizes the fixture or harness-launch presence bypass, not an inline environment assignment. The session-start hook keeps its `presence-bypass-<session>` stamp in the Plan Approval runtime directory for an attended harness launched with `AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1`.

Model tools cannot invoke hooks or write `aidlc/.aidlc-sessions/` or any `.aidlc-plan-approval/` or `<record>/.aidlc-engine/gate-words/` directory, as enforced by the [state-transition guard](../reference/06-hooks-and-tools.md#pretooluse-aidlc-state-transition-guardts).

If a memory file holds Guard Policy strict, `/aidlc config set guard.<fence> off` is refused with a sentence naming that file; edit its `Mode: strict` line to change it for everyone on the repo. Turning a fence `on` remains allowed.

Memory-held strict also overrides a fence you lowered earlier. The persisted `Guards Off` entry stays in the intent, but `/aidlc --status` then leaves that fence off its `Checks off:` line; the entry takes effect again only after the memory line no longer holds strict. A machine-wide kill switch still takes precedence.

Switching one off writes `- **Guards Off**: review-freeze (set by you)` into `aidlc-state.md` and one `GUARD_DISABLED` audit row (the line has one label: `set by you` while every check on it is yours, `set by a command` once one is not); switching it back on removes it from that list and writes `GUARD_RESTORED`. Setting `on` also raises a policy-lowered fence, records `- **Guards On**: review-freeze (set by you)`, and writes `GUARD_RESTORED`. The lines name only the switchable fences (a `plan-approval` entry written before plan approval became its own setting is still read); a persisted human-presence entry is ignored. `/aidlc --status` prints a `Checks off:` line naming each check that someone switched off (you for this work, or this machine's environment) and where that came from; the plan approval fence shows there as `plan re-approval`, the check on a plan edited after approval. The checks a lower Guard Policy turns off are not listed there: they go with the `Guard Policy:` line, which says where the policy came from. Precedence is the machine-wide kill switch, then per-work off unless memory holds strict, then per-work on, then the Guard Policy word, then on by default. Setting the Guard Policy word yourself covers every check in its own direction (each change written as `GUARD_DISABLED` or `GUARD_RESTORED`): `off` clears the checks this work kept on, so none is left on, `strict` clears the checks it turned off, so none is left off, and `relaxed` clears neither, so it never turns a check back on or off. A memory-held strict still wins, and a single check you switch after it still applies.

The reviewer-scope setting governs the dispatched reviewer's read/search bound. A checkout stamped as owning one team Unit still cannot write another Unit's `construction/` subtree; that ownership boundary is not switchable by Guard Policy, a per-work fence setting, or `AIDLC_DISABLE_REVIEWER_SCOPE_HOOK`.

Ask in your own words and the agent carries it out; a typed switch is the same setter, run by the agent from its first `next`. A switchable fence's main-session refusal names its switch. A setter that would turn a fence off, run without naming the message you asked in, says:

> Turning the review-freeze check off is the person's call. Run it with --message <id>, the message they asked in, when they ask for it.

A CLI setter that would turn plan approval off says:

> Turning plan approval off lets code generation start without the person approving the plan, so it is their call. Run it with --message <id>, the message they asked in, when they ask for it.

A setter that would change the policy to `relaxed`, run without naming the message you asked in, says:

> Setting Guard Policy relaxed lowers fences, which is the person's call. Run it with --message <id>, the message they asked in, when they ask for it.

Creation with an explicit `relaxed` flag below the scope's default (on `enterprise`), run with no message of yours on record in that chat, says the same:

> Setting Guard Policy relaxed lowers fences, which is the person's call. Run it with --message <id>, the message they asked in, when they ask for it.

Other fence names and `off` use the corresponding name or value; unattended runs append the driver guidance. Memory-held strict refuses before applying a switch or checking a bypass and instead names the memory file to edit. A human-presence refusal names no switch; it says no reply from the person is on record and what happened to one they already sent (the harness's hook steps, or `/aidlc --doctor`), and never asks them to reply again.

Human presence is the strictest of the five. It is what makes your approval yours, so neither Guard Policy nor a per-work setting lowers it: only `AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1` does, set machine-wide or recorded with `aidlc config flags --bypass`, and AI-DLC tells you while it is off. `AIDLC_UNATTENDED=1` separately withholds human-turn minting; it does not lower the fence.

### Who asked for this: the authority chain

Every action a guard sees is classified before anything is decided. Is it covered by a recorded human turn, by the workflow's own instruction, or by neither? This classification records who was working; it is separate from the setter the agent runs for the person's typed switch.

- **Your grant.** A message you sent after the workflow last told the agent what to do. It classifies the conductor and agents dispatched for that turn until the workflow issues its next instruction; it does not authorize a fence or policy change.
- **The workflow's instruction.** The stage the engine currently has in force. It covers the work that instruction asks for, whoever does it, including an approval still pending inside it. It does not cover the loop skipping one of its own steps, which is exactly what a fence notices.
- **Neither.** Something outside the instruction with nothing from you since: the narrowest cover, and the one an unreadable signal falls back to.

The question is never who is typing. A developer agent acts on the conductor's word and the conductor acts on yours, so authority flows down the chain: when the conductor dispatches an agent, the authority in force at that moment is stamped on the dispatch and the agent inherits it. An agent can never mint a grant for itself, and an unreadable signal narrows what is covered rather than widening it. The signals are ones the framework already keeps: the turn markers under `.aidlc-engine/` that record your last prompt against the workflow's last advancing command, the counters on the active-directive marker, and the dispatch stamp on the in-flight agent ledger.

This classification never lowers a fence or substitutes for the person's typed switch. Its job is the evidence trail: every time a lowered fence lets something through, the audit row names the authority in force, so a reader can see who was working when it happened. A changed input under `strict` is asked about at the governed boundary regardless of this classification.

### What you see when a guard decides

- **It stands aside.** Under Guard Policy `relaxed` or `strict`, one line names what lowered the fence, and the work continues: `Continuing past the plan re-approval check because it is off for this piece of work (guard policy relaxed (set by you)). Recorded in the audit trail: dispatch of aidlc-developer-agent`. Under `off` there is no line. One `GUARD_STOOD_ASIDE` row records the fence, the authority in force, how a grant was proven, and whether the actor was the main session or a dispatched agent. You are never asked "are you sure": the fence is already off.

  On Claude Code the hook emits one JSON `systemMessage`, which Claude Code shows to you as a hook message; the model does not see it, and the `GUARD_STOOD_ASIDE` row is the record. On Codex, opencode, and Kiro CLI you see the plain hook line. On Kiro IDE you do not: the IDE hands a hook's output to the agent only at session start and at prompt submit, so a stand-aside there is silent and the audit row is the only record of it. A refusal is different: when a hook blocks a tool call, the agent does see the reason. The row is written only when the intent already has an audit trail, so on Kiro IDE against a brand-new project with no ledger yet a stand-aside leaves neither the line nor the row. If you want to know what a lowered fence let through, read the `GUARD_STOOD_ASIDE` rows in the intent's `audit/` shards rather than relying on having seen the line.
- **It holds.** When memory does not hold Guard Policy strict, a switchable fence's main-session refusal says what is missing and adds one sentence telling the agent to offer the way through: if you meant to do this now, it asks whether to turn the review-freeze check off for this piece of work, and when you say so it turns it off and tells you so in one line. When memory holds strict, the refusal names the memory file instead of offering a switch. Human presence instead says no reply from the person is on record, never asks them to repeat it, and never advertises a switch.
  Plan approval never names a switch: turning it off is only ever your idea. A plan you have not approved yet, or one edited after approval under `strict`, is asked about by running `next`.
  Dispatched agents never see the switch sentence; their refusals redirect them to the main session.
- **It asks.** Under `strict`, an input that changed after you approved something is asked about once, naming what changed.

---

## Stage Customization

Each stage is a self-contained `.md` file in `.claude/aidlc-common/stages/[phase]/`. Stage files specify:

- **Metadata** — Stage number, phase, execution mode, lead/support agents
- **Inputs** — Prior artifacts to load
- **Steps** — Numbered execution sequence
- **Outputs** — Artifacts to produce
- **Completion** — Approval gate pattern

To modify a stage's behavior, edit its stage file directly. All stages reference the stage protocol for shared patterns (approval gates, question format, state tracking).

### Depth levels

Each scope has a default depth that controls artifact detail:

| Depth | Description |
|-------|-------------|
| **Minimal** | Brief artifacts, targeted analysis, no optional content |
| **Standard** | Balanced detail, covers primary and secondary concerns |
| **Comprehensive** | Full detail, extensive analysis, all optional content included |

You can override depth at any approval gate by requesting a different level.

---

## Status line (Claude Code and Codex)

On **Claude Code** and **Codex CLI**, AI-DLC can show where the work stands in the status line at the bottom of your terminal. It takes the place of the status line you set up yourself, so it is your choice: first-run setup asks once, and you can switch it any time. The other harnesses have no status line; they show workflow position through `/aidlc --status` and the progress line at each gate.

On Claude Code it looks like this, from a run on the `mvp` plan (drawing characters shown as plain text; the model, context and cost follow on the right):

```text
[AIDLC] inventory-api - IDEATION [##--------] 1/4 > Feasibility -- Architect Agent
```

This shows, in order: the piece of work, the current phase, phase progress (as a bar and a ratio, both scoped to the current phase), stage display name, and lead agent. While Reverse Engineering analyses ten or more repositories, the stage name is followed by how many of them are done, as in `> Reverse Engineering 37/190`. Before any work is selected it reads `[AIDLC] ready`. On the right come Claude Code's model, then `ctx:N%`, how much of the context window is used. When the Claude usage ledger has data, the tokens in and out and `$<usd>` follow for the active workflow and current transcript/session only; prior workflows and sessions are excluded. Setting `AIDLC_DISABLE_USAGE_TRACKING=1` turns usage tracking off entirely and removes this segment. [Your First Workflow](02-your-first-workflow.md) explains each segment.

The `$<usd>` value is a local estimate priced from **public list prices**, not a bill. When Amazon Bedrock is the recorded provider (`CLAUDE_CODE_USE_BEDROCK=1`), what Bedrock actually charges depends on your inference profile, region, service tier, and any negotiated or subscription pricing, so the figure may not match your invoice. Most of the token volume in a long workflow is cache reads — billed, at the reduced cache-read rate — so the counts and the estimate grow steadily; that is real usage, not inflation. To price new usage at your own rates, point `AIDLC_MODEL_RATES` at a rates file (see [Rate table and overrides](../reference/06-hooks-and-tools.md#rate-table-and-overrides)); totals already recorded keep the rates they were priced at. If you'd rather not show the estimate — while presenting, screen-sharing, or recording — set `AIDLC_DISABLE_USAGE_TRACKING=1` (see [Troubleshooting](15-troubleshooting.md#statusline-shows-a-cost-segment-you-dont-want-or-usage-tracking-concerns)).

### Turning it on or off

- At first-run setup (`aidlc config` in a project with no AI-DLC yet), AI-DLC asks: "Show AI-DLC's progress in your status line? It takes the place of your own while you work in this project." When you already have a status line of your own, the recommended answer is "No, keep mine"; when you have none, it is "Yes".
- Any time later: `/aidlc --statusline on` or `/aidlc --statusline off` in the chat (`$aidlc --statusline on|off` on Codex), or `aidlc config --statusline on|off` in the terminal. It asks nothing and prints one line: what changed and how to switch back. For example:

  ```text
  $ aidlc config --statusline on
  AI-DLC's status line shows in this project; /aidlc --statusline off turns it off.
  ```
- A setup that asks nothing (`--yes`, CI, a script, the copy channel, a teammate's clone at its first chat) adds no status line.
- A project that already showed AI-DLC's status line before this release keeps it, with no question. If it covers a status line of your own, the next refresh (or your first chat in a teammate's clone) says so once: "AI-DLC's status line replaces yours here; /aidlc --statusline off gives yours back."

**Claude Code: your own setting.** Your choice lives in your own `.claude/settings.local.json`, which git ignores, so each teammate chooses for themselves and nothing in the shared `.claude/settings.json` changes. Your answer is kept in `aidlc.settings.local.json` (also ignored), so setup never asks again. AI-DLC reads your own `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) only to recommend an answer, and never writes it. A status line your team set in the shared `.claude/settings.json` stays as it is. When your organization's managed Claude Code settings choose the status line, theirs shows whatever you pick.

AI-DLC's value is:

```json
"statusLine": {
  "type": "command",
  "command": "bun \"--config=$CLAUDE_PROJECT_DIR/.claude/tools/aidlc-bunfig.toml\" --no-env-file \"$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts\" engine statusline"
}
```

(`aidlc engine statusline` on a native install). It ships in `.claude/tools/data/harness.json` and reaches `.claude/settings.local.json` only when you turn it on.

**Codex CLI: the project's setting.** Codex has no per-person settings file inside a project, so on Codex the choice is the project's: `on` writes AI-DLC's `status_line` line into the `[tui]` table of the shared `.codex/config.toml`, for everyone working in the project, and `off` takes that one line out. Nothing else in the file changes, and your own `~/.codex/config.toml` is read only to recommend an answer, never written. Each person can instead add task progress to their own Codex status line with Codex's `/statusline` (the `task-progress` item is what AI-DLC keeps current). The line AI-DLC writes is:

```toml
[tui]
status_line = ["model-with-reasoning", "git-branch", "task-progress", "context-used"]
```

### Customizing the format

Edit `.claude/hooks/aidlc-statusline.ts` directly; the status line runs the project's copy, also on a native install. The output format is defined in the `main()` function near the end of the file. The hook reads phase, stage, and agent from `aidlc-state.md`, maps stage slugs to display names, and builds both the unicode progress bar and the `n/m` ratio from the same phase-local checkbox parse.

The file is AI-DLC's, so the next `aidlc config` in the project stops at your edit instead of replacing it:

```text
$ aidlc config --harness claude --yes
error: 1 config conflict(s): .claude/hooks/aidlc-statusline.ts (locally modified or unowned)
fix: to keep your version, move .claude/hooks/aidlc-statusline.ts somewhere else and run the same command again; to take the shipped version over it, run it again with --force.
```

Keep a copy of your version before you take the shipped one with `--force`.

---

## Tool Permissions

The `permissions.allow` list in `.claude/settings.json` pre-approves Claude Code tools so workflows run without per-call permission prompts. In a project set up with a native install, it begins (45 entries in all):

```json
"permissions": {
  "allow": [
    "Edit(/**)",
    "Task",
    "WebSearch",
    "Bash(aidlc engine *)",
    "Bash(aidlc doctor)",
    "Bash(aidlc doctor --verbose)",
    "Bash(aidlc version)",
    "Bash(aidlc --doctor)",
    "..."
  ]
}
```

Claude Code 2.1.296 names them when it first asks whether you trust the folder (shortened, drawing characters shown as plain text):

```text
 Accessing workspace:
 /home/you/inventory-api
 ...
 ! This folder pre-approves 45 tool permissions in .claude/settings.json:
   WebSearch, Edit(/**), Bash(aidlc engine *), Bash(aidlc doctor), Bash(aidlc doctor --verbose),
 Bash(aidlc version), Bash(aidlc --doctor), Bash(aidlc --doctor --verbose), and 37 more
 These will apply without asking. Only proceed if you trust this configuration.
 Security guide
 > No, exit
   Yes, I trust this folder
```

`Edit(/**)` covers creating and changing files anywhere in the project: in project settings Claude Code anchors a leading `/` at the project root. Writes outside the project ask, as they do in Claude Code by default. Reading and searching inside the project needs no entry. The copy channel pre-approves only AI-DLC's own workflow commands, each listed as AI-DLC runs it: its engine commands, `doctor`, `version`, `--doctor`, `status`, the read-only `config <section> --show --json` and `--help` forms, and its `aidlc-*.ts` tools; the native release rewrites them to `Bash(aidlc engine *)`. A `config` change, the commands that change the machine's AI-DLC install (`use`, `update`, `rollback`, `uninstall`, `system`), and the tool scripts behind them match no entry, so you approve them in Claude Code's own prompt. There is no bare `Bash`: Claude Code matches every subcommand of a compound command on its own and strips only a fixed set of known-safe environment variables, so an engine command stays pre-approved only when it runs bare. A `cd ... &&` prefix, an absolute `$CLAUDE_PROJECT_DIR` path, a `VAR=1` prefix, a pipe into `jq`, or a `$(...)` capture all prompt. A project's own build and test commands sit outside the list and prompt once; answering "Yes, and don't ask again" saves a rule for them in `.claude/settings.local.json`.

### How permissions work

- **Pre-approval, not a ceiling**: The `settings.json` allow list decides what runs without asking; a tool or command it does not list still runs once you approve Claude Code's prompt
- **Claude Code agents inherit the full session toolset** by default; `disallowedTools: Task` blocks nested subagent spawning on this harness
- **Optional per-agent narrowing**: An agent can be narrowed by adding a `tools:` allowlist to its frontmatter — omit it to inherit everything. Listing `tools:` drops inherited MCP tools unless the fully-qualified `mcp__<server>__<tool>` ids are also listed

### Expanding permissions

Only add tools to the allow list if you create custom stages that need additional capabilities.

### Narrowing permissions

Remove tools from the allow list to require manual approval for each use. Note that removing `Task` causes the four dispatched stages (2.1 Reverse Engineering pipeline, 2.2 Practices Discovery subagent, 2.4 User Stories mob, 3.5 Code Generation subagent) to prompt for permission on each delegation. Workspace detection (0.2) runs deterministically inside `aidlc-utility intent-create` — it does not use `Task`.

---

## Extending AI-DLC

The settings, scopes, depth, and stage edits above cover day-to-day tuning of a workflow you run. When you want to reshape the framework itself for your team — add a stage, add an agent, define a scope, teach a standing rule, wire a deterministic check, or add domain knowledge — that's a distinct job with its own guide: the **[Harness Engineer Guide](../harness-engineering/00-overview.md)**.

The dividing line is data versus code. Everything in that guide is a Markdown file with YAML frontmatter or a JSON config that the framework reads — no TypeScript edits. Where to go for each extension:

| You want to… | Start at |
|--------------|----------|
| Edit what a stage does, or add a new stage | [Anatomy of a Stage](../harness-engineering/01-anatomy-of-a-stage.md), [Adding a Stage](../harness-engineering/02-adding-a-stage.md) |
| Add or modify an agent | [Adding an Agent](../harness-engineering/03-adding-an-agent.md) |
| Define or tune a scope | [Scopes](../harness-engineering/04-scopes.md) |
| Teach a standing rule, or operate the learning loop | [Rules and the Learning Loop](../harness-engineering/05-rules-and-the-loop.md) |
| Wire a deterministic check (sensor) into a stage | [Sensors](../harness-engineering/06-sensors.md) |
| Add team domain knowledge | [Team Knowledge](../harness-engineering/07-team-knowledge.md) |

If your change is to the framework's *code* — the orchestrator, a hook, a CLI tool, the compile pipeline — that's the [Developer Reference](../reference/00-overview.md).

---

## Knowledge and Rules

For details on the two-tier knowledge system and the rule/learning-loop system, see:

- [Knowledge](08-knowledge.md) — Team knowledge directories and methodology reference files
- [Rules and the Learning Loop](09-rules-and-the-learning-loop.md) — Behavioral rules and the self-learning flow

---

## Next Steps

- [Scopes, Depth, and Test Strategy](05-scopes-and-depth.md) — Full scope-to-stage mapping
- [Agents](06-agents.md) — Agent permissions and capabilities
- [Troubleshooting](15-troubleshooting.md) — Statusline issues, hook configuration
- [Glossary](glossary.md) — Definitions for scope, depth, guardrail, knowledge
