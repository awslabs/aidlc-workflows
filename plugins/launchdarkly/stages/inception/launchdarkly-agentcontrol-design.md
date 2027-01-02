---
slug: launchdarkly-agentcontrol-design
number: 2.96
name: LaunchDarkly AgentControl Design
plugin: launchdarkly
phase: inception
execution: CONDITIONAL
condition: Execute when the work adds or changes a call to a large language model (a prompt, a model choice, or an agent) and the team manages it with LaunchDarkly AgentControl. Skip when the work calls no model, or when the person chooses to go on without AgentControl.
lead_agent: launchdarkly-agentcontrol-agent
support_agents:
  - aidlc-architect-agent
mode: inline
summary_confirmation: if-present
produces:
  - launchdarkly-agentcontrol-design
consumes:
  - artifact: requirements
    required: true
  - artifact: stories
    required: false
  - artifact: unit-of-work
    required: false
  - artifact: components
    required: false
  - artifact: launchdarkly-release-strategy
    required: false
requires_stage:
  - requirements-analysis
  - units-generation
  - launchdarkly-release-strategy
sensors:
  - required-sections
  - upstream-coverage
  - launchdarkly-plan-check
scopes:
  - enterprise
  - feature
  - mvp
  - classic
  - workshop
  - launchdarkly-release
ars:
  targets: [r, ve]
  cost: 3
inputs: <record>/inception/requirements-analysis/requirements.md, <record>/inception/user-stories/stories.md (if produced), <record>/inception/units-generation/unit-of-work.md (if produced), <record>/inception/domain-design/components.md (if produced), <record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md (if produced), the LaunchDarkly project read through the LaunchDarkly MCP server
outputs: launchdarkly-agentcontrol-design.md (under this stage's record dir, engine-resolved), with its machine-readable record in one json block
---

# LaunchDarkly AgentControl Design

Design one LaunchDarkly AgentControl config for each place this work calls a
large language model, so its prompt or instructions, model, and parameters
live in LaunchDarkly, change without a deploy, and can be compared and rolled
back. This stage only reads LaunchDarkly. It creates nothing; LaunchDarkly
Setup, at the end of Construction, creates the configs after the person
confirms them.

## Steps

### Step 1: Load Prior Context

- Read the requirements from `<record>/inception/requirements-analysis/requirements.md`.
- Read the stories, units, and components when they were produced (`<record>/inception/user-stories/stories.md`, `<record>/inception/units-generation/unit-of-work.md`, `<record>/inception/domain-design/components.md`).
- Read the release strategy from `<record>/inception/launchdarkly-release-strategy/launchdarkly-release-strategy.md` (if produced): use its LaunchDarkly project, and note any flag that gates an AI feature.
- On brownfield, read the code knowledge base at `aidlc/spaces/<active-space>/codekb/<repo>/`: find each existing model call (provider SDK, model ID, parameters, prompt text with file and line, tools, retries) and any LaunchDarkly AI SDK already in use.

List every model call the work adds or changes. When there is none, run
`{{INVOKE}} engine orchestrate report --stage launchdarkly-agentcontrol-design --result skipped --reason 'The work calls no language model'`
and run `next`.

### Step 2: Connect to LaunchDarkly

Run the connection check in your `agentcontrol.md` knowledge. When the person
chooses to go on without AgentControl, report the stage skipped with their
reason, as in Step 1. Use the project the release strategy names; otherwise
find it with `get-projects` as that strategy's stage does, and ask only when
several fit.

Read what exists before designing: `get-agent-configs` with the `projectKey`
(existing configs and their naming), `get-ai-model-configs` with a `query`
for each model the design considers (its `modelConfigKey` and `modelName`),
`get-ai-tools`, and `get-prompt-snippets`. When AgentControl answers that the
project has no access to it, tell the person in one line that AgentControl is
a LaunchDarkly add-on, and offer to go on without it.

### Step 3: Design Each Config

For each model call, settle the decisions in the design table of your
`agentcontrol.md` knowledge:

- The key, name, mode, the units that call it, the call site, and the context
  kind it is evaluated with.
- The baseline variation: the model, parameters, and messages or instructions
  the code would use without LaunchDarkly. On brownfield it is today's call,
  moved as it is.
- Candidate variations, only for a hypothesis the requirements or the person
  state, one change each.
- Template variables and the source of each value; tools (with the code that
  defines each schema); shared text as snippets; structured output.
- Judges, their sampling rate, and whether they run inline or in the
  background; say what the extra model calls cost.
- The fallback: the baseline call kept in the code, or `disabled` with the
  degraded response the product accepts.
- Targeting per environment (the baseline as the default) and the candidate's
  rollout: none, testers or a rule (`targeting`), a `percentage`, a `guarded`
  rollout started in the LaunchDarkly UI, or an `experiment`.
- Content capture, and which context attributes are private.
- The AI SDK and handler packages for the language the unit is written in.

Keep credentials and personal data the feature does not need out of every
prompt, instruction, snippet, and variable.

### Step 4: Ask What Only the Person Can Decide

When a decision is not settled by the requirements, the code, or the
project's existing configs, create the questions file
`<record>/inception/launchdarkly-agentcontrol-design/launchdarkly-agentcontrol-design-questions.md`
and follow the stage-protocol.md question flow, then its consolidated summary
confirmation. Typical questions, each with your recommendation:

- Which model and provider, when the requirements leave it open.
- Whether to add a candidate variation now, and what it tests.
- Whether to run judges on live traffic, at what sampling rate.
- Whether prompts and completions may be captured in traces.
- What the feature does when no model answer is available, when the baseline
  call cannot be kept as the fallback.

### Step 5: Write the AgentControl Design

Write `launchdarkly-agentcontrol-design.md` in this stage's record folder.
When the active space has the template `memory/templates/launchdarkly-agentcontrol-design.md`,
fill its sections; they are:

- `## LaunchDarkly Project`: the project key, and the environments that will
  serve each config.
- `## Configs`: one entry per config: key, name, mode, the units and call site
  (cite the requirement IDs from `inception/requirements-analysis/requirements.md`),
  context kind, variables, and the AI SDK packages.
- `## Variations`: per config, the baseline and each candidate with its model,
  parameters, and prompt or instructions, and the hypothesis a candidate
  tests.
- `## Tools, Snippets and Judges`: per config, what it attaches.
- `## Fallback and Data Handling`: per config, the fallback, content capture,
  and private attributes.
- `## Rollout`: per config and environment, what is served first, and how a
  candidate reaches more people and is rolled back.
- `## Record`: exactly one fenced `json` block, the only one in the file:

```json
{
  "schema_version": 1,
  "project_key": "support",
  "configs": [
    {
      "key": "ticket-summary",
      "name": "Ticket summary",
      "mode": "completion",
      "units": ["support-api"],
      "call_site": "summarize_ticket() in support_api/summary.py",
      "context_kind": "user",
      "sdk": ["launchdarkly-ai-server", "launchdarkly-ai-claude-messages"],
      "variations": [
        { "key": "baseline", "role": "baseline", "provider": "Anthropic", "model_config_key": "Anthropic.claude-sonnet-4-5", "model": "claude-sonnet-4-5" },
        { "key": "haiku-cost-test", "role": "candidate", "provider": "Anthropic", "model_config_key": "Anthropic.claude-haiku-4-5", "model": "claude-haiku-4-5" }
      ],
      "fallback": "baseline",
      "tools": [],
      "snippets": [],
      "judges": [ { "metric": "$ld:ai:judge:relevance", "sampling_rate": 0.1 } ],
      "content_capture": false,
      "rollout": { "serve": "baseline", "candidate": "haiku-cost-test", "method": "percentage" }
    }
  ]
}
```

`mode` is `completion` or `agent`; `fallback` names the variation the code's
fallback mirrors, or is `disabled`; `rollout.method` is `none`, `targeting`,
`percentage`, `guarded`, or `experiment`, and names a `candidate` unless it is
`none`.

### Step 6: Completion Handoff

Hand completion to `stage-protocol.md` via
`{{INVOKE}} engine orchestrate report --stage launchdarkly-agentcontrol-design --result <outcome>`.
That `report` call owns every lifecycle transition and advancement; never
perform one in prose, and never narrate this bookkeeping to the person.

### Step 7: Present Completion & Request Approval

Completion emoji: :robot:
Review path: `<record>/inception/launchdarkly-agentcontrol-design/`
In the summary, name each config with its mode and baseline model, say what
the code does without LaunchDarkly, and say that nothing was created in
LaunchDarkly yet.
Standard 2-option approval (Approve / Request Changes).

## Sensors

This stage's output is a markdown artefact under `<record>/inception/launchdarkly-agentcontrol-design/`.

Imports: `required-sections`, `upstream-coverage`, `launchdarkly-plan-check`.

Upstream targets: `requirements`. `launchdarkly-plan-check` reads the `## Record` block: config keys, modes, variations with a provider and model, a fallback for every config, and a rollout that names its variations.

## Learn

When `directive.protocol_modules` lists `learnings`, follow
`stage-protocol-learnings.md`: keep the diary at `directive.memory_path` while
working, and take the learnings step before the approval gate; that module says
when it asks the person anything. When the module is absent, skip both the diary
and the step.
