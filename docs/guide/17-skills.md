# Skills and Runner Commands

**AI-DLC is a family of commands.** Alongside the `/aidlc` orchestrator you get a set of typeable one-word runner commands: one per scope, one per stage, and one for setup. They are convenience doors onto slices the orchestrator already exposes, so you can reach the whole framework from `/aidlc` alone, or skip the flags and type the door you want.

> **Harness note.** This chapter uses Claude Code's surfaces — skills under
> `.claude/skills/`, typed with a leading `/` from the picker. Kiro ships the same
> runner set under `.kiro/skills/` (also `/`-typed); Codex ships them to
> `.agents/skills/` and types them with `$` (`$aidlc-bugfix`). The runner *set* and
> what each does are identical across harnesses — only the directory and prefix
> differ. See [Running on other harnesses](harnesses/README.md).

---

## Many skills, one engine

Every command this implementation ships is a skill under `.claude/skills/`. They all drive the same deterministic engine — they differ only in what they bake in before they start:

- **`/aidlc`** - the full orchestrator. No flags baked in: you describe what you want, the agent proposes a plan for it and you confirm it, then it drives every stage in the plan to completion. This is the one you reach for most.
- **Scope-runners** - `/aidlc-bugfix`, `/aidlc-express`, `/aidlc-feature`, `/aidlc-mvp`, `/aidlc-security-patch`. Same full workflow, with a scope fixed and no plan to propose.
- **Stage-runners** - `/aidlc-domain-design`, `/aidlc-code-generation`, and 29 more. Run one stage in isolation, never touching your main workflow. Plugin-owned stages use their bare plugin-prefixed command name, such as `/test-pro-integration`.
- **`/aidlc-init`** - start a piece of work. With `--scope <name>` and a description it creates the intent (runs the whole Initialization phase) in one step and stops. With `--scope <name>` alone it creates nothing yet: it asks what the work is for, and your answer starts it. With only a description it first shows the same plan offer as `/aidlc`, then continues like `/aidlc`. Unlike `/aidlc`, a description that starts with a scope name ("feature flags for billing") is still read as a description. Work already in progress is left as it is, and the new work starts beside it.
- **Session skills** — `/aidlc-session-cost`, `/aidlc-replay`, `/aidlc-outcomes-pack`. Read-only views over a workflow; covered in [Session Management](11-session-management.md).
- **`/aidlc-compose`** - the adaptive composer: it reads your task, proposes the stages that fit it, and after you approve runs it as a plan of its own. Same as `/aidlc compose`; see [The Adaptive Composer](05-scopes-and-depth.md#the-adaptive-composer).
- **`/aidlc-knowledge`** - the DocumentKB: index the team's own documents (PDFs, Word files, Markdown, plain text) into a per-space catalog agents can cite. Standalone like the session skills, but read-write: it changes the catalog and emits document audit events (never workflow state). Same surface as `/aidlc knowledge <verb>`; see [CLI Commands](12-cli-commands.md) for the verbs.
- **`/aidlc-issue-report`** - when a run went wrong, even when you cannot quite say how: it gathers what AI-DLC and your AI tool left on this machine (every row of the audit record, the state, hook health, doctor's findings, and the events of the tool's own chat log for this project) into one folder to send to the AI-DLC team, who analyse it. Your names, your company's and your project's details, and what you or an agent wrote are replaced by labels (a repeat keeps its label, so the team still sees it). It does not diagnose anything; it checks the folder before handing it over (refusing a value that still looks like it could identify a person, a company or a machine), asks you to read its cover once and to say it can go, and never sends anything itself. On Codex, type `$aidlc-issue-report`; elsewhere you can also just ask for an issue report. See [Troubleshooting](15-troubleshooting.md).

Everything a runner does is reachable from `/aidlc` with a flag. The runners are packaging — typing `/aidlc-bugfix` and seeing it in your `/` menu is good ergonomics, nothing more. Delete every runner and the shortcuts go; the capability stays, reachable through `/aidlc` flags.

Generated runners are **explicit-only** wherever the host allows it: on Claude Code, Cursor, and GitHub Copilot (VS Code and the CLI) each runner carries `disable-model-invocation: true` (on Codex, `allow_implicit_invocation: false` in its `agents/openai.yaml`), so the agent never starts one on its own and its description stays out of the skill listing the model reads every turn. You start a runner by typing it. A headless `copilot -p "/aidlc-bugfix ..."` still runs the runner: Copilot hands the typed line to the agent as text, and the shipped `AGENTS.md` tells the agent to read that runner's file. Kiro CLI, Kiro IDE, and opencode have no such setting, so there the agent can still start a runner by itself. `/aidlc` is not a runner and stays available to the agent.

---

## Scope-runners — a named door per problem class

A scope-runner drives the full workflow with one scope locked in. Use it when you already know what kind of work you're doing and want to skip the plan proposal.

```
/aidlc-bugfix          Fix a specific bug
/aidlc-express         Lightest run: requirements to deploy, no design pass, no reviewers
/aidlc-feature         Full lifecycle for new features, practical depth
/aidlc-mvp             Skip operations, ship the core
/aidlc-security-patch  CVE response
```

Each is identical to passing `--scope` to the orchestrator:

```
/aidlc-bugfix          ==  /aidlc --scope bugfix
/aidlc-express         ==  /aidlc --scope express
/aidlc-feature         ==  /aidlc --scope feature
```

You can pass a description and flags straight through, exactly as you would to `/aidlc`:

```
/aidlc-bugfix The profile API returns 500 when display_name is null
/aidlc-feature --status
```

**Five core scopes ship a runner** — the high-traffic ones marked `runner: true` in their scope files. The framework defines 11 scopes total (see [Scopes, Depth, and Test Strategy](05-scopes-and-depth.md)); every other one — `enterprise`, `poc`, `infra`, `refactor`, `classic`, `workshop` — is always reachable through the orchestrator. Plugin-owned scopes can also set `runner: true`; their runner uses the bare plugin-prefixed scope name, such as `/test-pro-validation`.

```
/aidlc --scope enterprise
/aidlc --scope poc
```

Once a workflow has started, its scope is fixed in `aidlc-state.md`, so re-running the same runner resumes the workflow rather than restarting it. To run under a different scope, use `/aidlc --scope <name>`.

---

## Stage-runners — run one stage, leave your workflow alone

A stage-runner runs a **single stage in isolation**. It uses the stage's configured agents and reviewer, records a synthetic completion, and stops without workflow learnings or an approval gate. It never advances your main workflow's `Current Stage`; the tool itself enforces that isolation.

```
/aidlc-domain-design
/aidlc-code-generation
/aidlc-requirements-analysis
/aidlc-reverse-engineering
```

Each one packages `/aidlc --stage <slug> --single`:

```
/aidlc-code-generation    ==  /aidlc --stage code-generation --single
```

### When you'd use one

- **Apply one piece of methodology without committing to a workflow.** You want a requirements analysis on a problem, but you're not ready to drive a whole lifecycle. Run `/aidlc-requirements-analysis`, get the artifact, stop.
- **You're the orchestrator.** You're sequencing the work by hand and want the framework to run just the stage in front of you — the human drives, the framework supplies one stage of methodology.
- **Re-run a stage in isolation** while your main workflow sits parked at a different point. The run does not move your workflow; it writes the stage's documents where your work keeps them, after keeping a copy of the files already there.

### Why it's safe

The `--single` invariant is tool-enforced. `next --single` records the isolated
start before work begins; `report --single` can only close that same synthetic
attempt and refuses a direct completion with no start. Neither operation writes
your main workflow's `Current Stage`. If a runner ever tried to advance the main
pointer, the engine returns an error instead. When your work's record already
holds files for the stage, `next --single` copies them to
`archive/<time>-<stage>/` in that record before the run starts, and one line
names the folder.

The three bootstrap **initialization** stages ship no stage-runner - creating half an intent has no standalone meaning. Instead the whole initialization phase is packaged as one command:

```
/aidlc-init --scope <name> <description>   create the intent in one step, then stop
/aidlc-init --scope <name>                 ask what the work is for, then start it
/aidlc-init <description>                  plan offer first, then continue (a leading scope name is part of the description)
```

---

## The runner families at a glance

| Family | Examples | What it does | Orchestrator equivalent |
|---|---|---|---|
| Orchestrator | `/aidlc` | Full workflow, the plan proposed for you to confirm | - |
| Scope-runner | `/aidlc-bugfix`, `/aidlc-express`, `/aidlc-feature`, `/aidlc-mvp`, `/aidlc-security-patch` | Full workflow, scope fixed, no plan to confirm | `/aidlc --scope <name>` |
| Stage-runner | `/aidlc-domain-design`, `/aidlc-code-generation`, ... (31 total) | One stage in isolation, never advances your workflow | `/aidlc --stage <slug> --single` |
| Init wrapper | `/aidlc-init` | Start a piece of work: with `--scope` and a description, create it in one step; with `--scope` alone, ask what it is for first; with only a description, the plan offer first | `/aidlc --scope <name>`, or `/aidlc <description>` on a fresh workspace (except a leading scope name) |
| Session views | `/aidlc-session-cost`, `/aidlc-replay`, `/aidlc-outcomes-pack` | Read-only workflow reports | see [Session Management](11-session-management.md) |
| Composer | `/aidlc-compose` | Propose a plan made for your task, then run it after you approve | `/aidlc compose` |
| Document knowledge | `/aidlc-knowledge` | Index and read the team's own documents (per-space DocumentKB) | `/aidlc knowledge <verb>` |
| Issue report | `/aidlc-issue-report` | A run's records, with sensitive details removed, to send to the AI-DLC team | builds on `/aidlc --doctor --export` |

There's one stage-runner for every runnable stage in the lifecycle, unless the stage's file says `runner: false`. To see the full set, list your skills directory. In a project set up for Claude Code with `aidlc config` (shortened):

```text
$ ls .claude/skills/
aidlc
aidlc-approval-handoff
aidlc-bugfix
aidlc-build-and-test
aidlc-ci-pipeline
aidlc-code-generation
aidlc-code-review
aidlc-compose
...
aidlc-session-cost
aidlc-team-formation
aidlc-units-generation
aidlc-user-stories
```

That is 44 entries: `/aidlc`, the 31 stage-runners, the 5 scope-runners, `/aidlc-init`, `/aidlc-compose`, `/aidlc-knowledge`, `/aidlc-issue-report` and the 3 session skills.

---

## Author your own runner — write a stage file

Here's the part that matters if you're customizing the framework: **you don't write runners by hand.** They're generated from the compiled stage graph and your scope files.

To add a stage-runner, add a stage. Write the stage file, recompile the graph, and regenerate:

```bash
aidlc engine gen runners
```

The generator reads the compiled stage list (the one source of truth) and emits a runner shell per runnable stage. Your new stage's `/aidlc-<your-stage>` command appears automatically — no runner file to author, no boilerplate to copy. Scope-runners work the same way for scopes whose frontmatter declares `runner: true`; `scopes --all` emits runners for every scope file.

```bash
aidlc engine gen runner-scopes      # generate scope-runners
```

Because the runner set is derived rather than hand-maintained, it can't drift from the stages and scopes it covers. Two checks fail CI the moment the on-disk set diverges from the source of truth:

```bash
aidlc engine gen runners --check             # stage-runner drift
aidlc engine gen runner-scopes --check       # scope-runner drift
```

In a project where nothing has drifted, the stage-runner check prints:

```text
$ aidlc engine gen runners --check
stage-runner set is in sync with the compiled stage graph (31 runners).
```

A stage added to the graph without a regenerated runner — or an orphan runner for a stage that's gone — fails loudly with a diff. Adding a stage file and regenerating is the whole authoring path; the runner follows as a consequence the generator maintains for you.

For the mechanics of writing a stage file, see [Customization](13-customization.md) and [Phases and Stages](04-phases-and-stages.md). For the engine, the directive contract, and how a runner shell drives `next`/`report` under the hood, see the reference chapter on the [Skill System](../reference/17-skill-system.md).

---

## Quick reference

```
# Full workflow
/aidlc                              propose a plan, run everything
/aidlc --scope enterprise           any of the 11 scopes

# Scope-runners (the 5 high-traffic doors)
/aidlc-bugfix · /aidlc-express · /aidlc-feature · /aidlc-mvp · /aidlc-security-patch

# One stage, isolated (never advances your workflow)
/aidlc-code-generation              == /aidlc --stage code-generation --single

# Start a piece of work (Initialization phase)
/aidlc-init --scope <name> <desc>   create it in one step, then stop
/aidlc-init --scope <name>          ask what the work is for, then start it
/aidlc-init <description>           plan offer first, then continue

# Add your own: write a stage/scope file, then
aidlc engine gen runners
aidlc engine gen runner-scopes
```

See also: [CLI Commands](12-cli-commands.md) · [Scopes, Depth, and Test Strategy](05-scopes-and-depth.md) · [Customization](13-customization.md)
