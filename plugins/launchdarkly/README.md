# launchdarkly: feature flags, Release Autopilot and AgentControl for AI-DLC

This AI-DLC plugin makes a LaunchDarkly feature flag and a safe release part of
the work AI-DLC builds, and moves the prompts and model settings of the
application's language model calls into LaunchDarkly AgentControl. It follows
the Release Autopilot loop (classify, flag, release, clean up) as AI-DLC
stages:

- **Inception** decides which changes ship behind a flag, how each flag is
  released across environments (with the project's release plans, triggers,
  and guardrail metrics), and designs one AgentControl config per model call.
- **Construction** wires the flags and configs into the code with fallbacks,
  tests every flag on, off and on its fallback and every config served and on
  its fallback, then creates the flags, metrics and configs in LaunchDarkly and
  records each flag's release, after the person says yes to the list.
- **Operation** deploys the change turned off, sends the deploy signal that
  starts the release, adds kill switches to the runbooks, and closes with a
  review of where each release stands and how each temporary flag leaves the
  code.

The plugin works through the LaunchDarkly hosted MCP server, signed in as the
person, so every call can do only what their LaunchDarkly role allows.

## What the plugin adds

### New stages

| Stage | Phase | Lead | Runs in | Produces |
| --- | --- | --- | --- | --- |
| `launchdarkly-release-strategy` (LaunchDarkly Release Strategy) | Inception, after the core Inception stages | `launchdarkly-release-agent` | `enterprise`, `feature`, `mvp`, `classic`, `workshop`, `launchdarkly-release` | `launchdarkly-release-strategy` |
| `launchdarkly-agentcontrol-design` (LaunchDarkly AgentControl Design) | Inception, after the release strategy | `launchdarkly-agentcontrol-agent` | the same | `launchdarkly-agentcontrol-design` |
| `launchdarkly-setup` (LaunchDarkly Setup) | Construction, after Build and Test | `launchdarkly-release-agent` | the same | `launchdarkly-setup-record` |
| `launchdarkly-release-review` (LaunchDarkly Release Review) | Operation, last | `launchdarkly-release-agent` | `enterprise`, `feature`, `workshop`, `launchdarkly-release` | `launchdarkly-release-review` |

All four are `CONDITIONAL` and `mode: inline`: each one reports itself skipped
when the work has nothing for it (no flagged change, no model call, nothing
to create, nothing to review) or when the person chooses to go on without
LaunchDarkly. A plugin stage runs after the core stages of its phase, so the
two Inception stages come after Delivery Planning, Setup after CI Pipeline,
and the Release Review after Feedback & Optimization.

The two Inception stages and the Release Review only read LaunchDarkly. Setup
is the one stage that writes, and it writes only what the person approved in
one list. The Release Review changes a rollout or targeting only when the
person asks for that change.

### Core stages it extends

| Core stage | What the plugin adds |
| --- | --- |
| `code-generation` | Reads the unit's flags and configs into the developer's brief, puts the wiring in the plan the person approves, and checks the wiring before the code summary, which gains a `## LaunchDarkly Wiring` section |
| `build-and-test` | Runs each flag's on, off and fallback paths and each config's served and fallback paths, writes `launchdarkly-flag-test-matrix`, and runs the `launchdarkly-plan-check` sensor |
| `deployment-pipeline` | Adds the deploy-signal step for environments whose release starts on deploy |
| `deployment-execution` | Checks after each deploy what will start the release there, and logs it |
| `observability-setup` | Checks that guardrail metrics receive events, and adds alarms on model call errors and fallbacks |
| `incident-response` | Adds a LaunchDarkly kill switch per flag and config to the runbooks |
| `reverse-engineering`, `requirements-analysis` | Join the `launchdarkly-release` scope (no prose change) |
| `aidlc-developer-agent` (persona) | A mandatory wiring rule after its knowledge preflight, and a Collaboration line |

### Other pieces

| Piece | Files |
| --- | --- |
| Agents | `agents/launchdarkly-release-agent.md`, `agents/launchdarkly-agentcontrol-agent.md` |
| Knowledge | `knowledge/launchdarkly-release-agent/` (Release Autopilot method, MCP tool map), `knowledge/launchdarkly-agentcontrol-agent/agentcontrol.md`, `knowledge/aidlc-developer-agent/launchdarkly-sdk-wiring.md` |
| Scope | `scopes/launchdarkly-release.md`: one change to existing code, flagged and released (keywords such as "behind a flag", "guarded rollout", "release autopilot") |
| Sensor | `sensors/aidlc-launchdarkly-plan-check.md` with `tools/aidlc-sensor-launchdarkly-plan-check.ts`: advisory, at the gate of the two Inception stages and Build and Test |
| House rules | `memory/rules.md` (team level) and `memory/phases/construction.md` |
| Section policy | `memory/templates/` for the five artifacts, checked by the `required-sections` sensor |
| Doctor check | `tools/launchdarkly-doctor.ts` |

### The plan check

`launchdarkly-plan-check` reads the one `json` block under `## Record` in the
release strategy, the AgentControl design and the flag test matrix. It
reports what LaunchDarkly would refuse or what would go wrong in a release: a
key LaunchDarkly does not accept, a flag with no fallback or a temporary flag
that falls back to the new behavior, a temporary flag with no cleanup
condition, a held environment whose trigger would start it, a dated start
LaunchDarkly cannot enforce, a planned metric `create-metric` cannot create,
a config variation the AI SDK would refuse, and any planned flag or config
whose paths the tests did not cover. It is advisory: the agent fixes its own
record before the gate, and the gate never blocks on it.

## Before the first run

- A LaunchDarkly account. Release plans, auto-release, guarded rollouts and
  auto-cleanup need the Release Autopilot product; AgentControl is an add-on.
  The stages say so in one line and go on without what the account lacks.
- A LaunchDarkly role that can create and update flags and AgentControl
  configs in the project (LaunchDarkly recommends the Writer base role or the
  Project developer preset role). Recording releases needs
  `createAutomatedRolloutConfig`, and Release Autopilot needs `talkToVega`.
- For environments that release on deploy, a LaunchDarkly API access token
  whose role allows `updateAutomatedRolloutConfig`, stored as a secret in the
  deployment pipeline. A person creates it; the plugin never reads or prints
  tokens.
- The LaunchDarkly hosted MCP server in your harness (below).

## Configure the MCP server

A plugin cannot ship MCP configuration yet
([#3211](https://github.com/awslabs/aidlc-workflows/issues/3211)), so add the
server to your harness yourself. It is `https://mcp.launchdarkly.com/mcp`, it
signs in with OAuth as you, and it is not available in LaunchDarkly's federal
environments or EU instance (LaunchDarkly's local MCP server covers those).
Name it `launchdarkly`.

- **Claude Code:** `claude mcp add --transport http launchdarkly https://mcp.launchdarkly.com/mcp`,
  then run `/mcp` to sign in.
- **Cursor:** add it to `.cursor/mcp.json` as
  `{"mcpServers": {"launchdarkly": {"url": "https://mcp.launchdarkly.com/mcp", "headers": {}}}}`,
  then click **Connect** in Cursor's MCP settings.
- **Other harnesses:** open the [install page](https://mcp.launchdarkly.com/mcp)
  and follow the steps for your client, or see
  [LaunchDarkly hosted MCP server](https://launchdarkly.com/docs/home/getting-started/mcp-hosted).

When you narrow the server with its `toolsets` URL parameter, keep `flags`,
`releases`, `agent-control`, `experiments`, `account`, and `approvals`.
LaunchDarkly Setup creates and updates resources, so keep the default write
access; each write still waits for your yes. Whatever the MCP tools return is
sent to your harness's model provider, as LaunchDarkly's documentation says.

## Install

The plugin is built like AI-DLC's own plugins, into the `aidlc-plugins`
catalogue they share. In a checkout of this repository,
`bun scripts/package.ts` writes it to `dist/plugins/`; a native install keeps
the catalogue at `${XDG_DATA_HOME:-$HOME/.local/share}/aidlc/plugins/` on
Linux and macOS and at `%LOCALAPPDATA%\aidlc\plugins\` on Windows
([Plugins](../../docs/guide/18-install-and-lifecycle.md#plugins)). Below,
`<catalogue>` is that folder.

**Claude Code** (then start a new session in the AI-DLC project):

```text
/plugin marketplace add <catalogue>
/plugin install aidlc-launchdarkly@aidlc-plugins
```

**Codex CLI:**

```text
codex plugin marketplace add <catalogue>
codex plugin add aidlc-launchdarkly@aidlc-plugins
```

**Kiro IDE and Kiro CLI v3** (no plugin store; copy the folder, then compose):

```bash
cp -r <catalogue>/launchdarkly/kiro-ide/.kiro <project>/
AIDLC_PLUGIN_ROOT="<project>/.kiro/aidlc-plugins/aidlc-launchdarkly" AIDLC_PROJECT_DIR="<project>" \
  AIDLC_HARNESS_DIR=.kiro aidlc engine plugin sync
```

Then confirm with `/aidlc --doctor`: it lists `Plugin check (launchdarkly):`
rows. To turn the plugin off in a project, keep only core enabled with
`aidlc engine plugin select aidlc`; `aidlc engine plugin select aidlc,launchdarkly`
turns it back on. After an AI-DLC upgrade, run `aidlc engine plugin sync`
(Claude Code and Codex do it at the next session start).

## Use it

Run work as usual in `feature`, `enterprise`, `mvp`, `classic`, or `workshop`:
the launchdarkly stages join the line and skip themselves when the work has
nothing for them. For one change to existing code that should ship behind a
flag, run the plugin's own scope:

```text
/aidlc --scope launchdarkly-release put the new checkout flow behind a flag and release it with a guarded rollout
```

## Testing this plugin

```bash
bun dist/claude/.claude/tools/aidlc-plugin-validate.ts plugins/launchdarkly
bun dist/claude/.claude/tools/aidlc-plugin-test.ts plugins/launchdarkly --install <claude-project> --harness claude
bash tests/run-tests.sh --integration --filter 'plugin-launchdarkly'
```

`tests/plugin.test.ts` composes the plugin into Claude Code and Kiro IDE
installs and checks the graph, the scope, every contributed step's place, the
templates, a real fire of the plan check through the installed dispatcher,
and doctor. `tests/sensor.test.ts` covers each finding the plan check
reports, the example records the stages show, and the worker's `main(argv)`
contract.

## See also

- [Authoring a Plugin](../../docs/harness-engineering/10-authoring-a-plugin.md)
- [Plugin Mechanism](../../docs/reference/18-plugin-mechanism.md)
- LaunchDarkly's own agent skills, [launchdarkly/ai-tooling](https://github.com/launchdarkly/ai-tooling),
  which go deeper on each task the stages hand to the agent
