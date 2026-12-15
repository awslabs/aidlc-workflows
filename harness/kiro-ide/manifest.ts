// harness/kiro-ide/manifest.ts — the Kiro distribution row for Kiro's unified
// agent harness, which Kiro IDE 1.x and Kiro CLI v3 both run and both read
// from the same .kiro/ tree.
//
//   - Agents ship as Markdown only. The conductor is an authored aidlc-aidlc.md;
//     persona files come from core and receive native tools/permissions.
//   - settings/cli.json asks Kiro CLI for the v3 engine and the aidlc agent.
//     The v2 engine runs no .kiro/hooks at all, and a hook cannot detect that
//     from inside. Kiro CLI 2.33.0 reads the engine only from the person's own
//     settings or the command line (measured: a project value is ignored, and
//     `kiro-cli settings --workspace chat.agentEngine` is refused), so every
//     line here that tells a person to start Kiro CLI's chat says
//     `kiro-cli --v3`; older Kiro CLI releases still read the pin. Kiro IDE
//     does not read this file.
//   - Always-included steering carries the active-space memory text, written
//     by the engine (core/tools/aidlc-includes.ts kiroIdeSteering) and
//     gitignored; the shipped file is its reference form.
//   - Hooks ship as v1 .kiro/hooks/*.json only; both surfaces register them at
//     session start. IDE 0.x .kiro.hook files are not shipped: IDE 1.x never
//     executes them.

import { join } from "node:path";
import { sharedKnowledgeResources } from "../../scripts/agent-knowledge.ts";
import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import {
  copyChannelDelegateShellDeny,
  nativeDelegateShellDeny,
  RISKY_SHELL_FORMS,
  riskyFormDenyLines,
  shellDenyLines,
} from "./delegate-shell-deny.ts";
import onboardingFills from "./onboarding.fills.ts";

const DELEGATION_AGENTS = [
  "aidlc-composer-agent",
  "aidlc-developer-agent",
  "aidlc-architect-agent",
  "aidlc-product-lead-agent",
  "aidlc-architecture-reviewer-agent",
  "aidlc-product-agent",
  "aidlc-design-agent",
  "aidlc-delivery-agent",
  "aidlc-aws-platform-agent",
  "aidlc-compliance-agent",
  "aidlc-devsecops-agent",
  "aidlc-quality-agent",
  "aidlc-pipeline-deploy-agent",
  "aidlc-operations-agent",
] as const;

// The composer's one file: the grid it writes before each validate-grid run
// (the proposalPath detect --json prints). It writes no scope and not the
// scope grid; saving a scope is the engine's `scope save`.
const composerProposalPath = "aidlc/spaces/*/intents/.aidlc-engine/composer-proposal.json";
// A side-by-side worker's own unit records sit in its worktree, a top-level dot
// entry (`.aidlc/worktrees/bolt-<id8>_<slug>`); its code there still asks.
const spacePaths = ["aidlc/spaces/**", ".aidlc/worktrees/*/aidlc/spaces/**"];

const quoted = (paths: readonly string[]) =>
  paths.map((path) => `        - "${path}"`);

// The name a plugin's agent stands under here: the guard admits it no role of
// its own, so its deny is the one most personas carry.
const PLUGIN_AGENT = "plugin-agent";

// Each persona's shell deny admits what the guard admits that persona, and
// refuses a risky shell form on any AI-DLC command.
const copyShellDeny = new Map<string, string[]>(
  [...DELEGATION_AGENTS, PLUGIN_AGENT].map((agent) => [agent, [
    ...shellDenyLines(copyChannelDelegateShellDeny(".kiro", agent)),
    ...riskyFormDenyLines(["bun .kiro/tools/aidlc"]),
  ]]),
);

// Shell forms that can run, expand, or redirect more than the one command a
// rule names. Kiro judges each part of a chain or substitution on its own
// (delegate-shell-deny.ts), but a variable, a redirect, or a PowerShell array
// or hashtable stays inside its part; the rest are listed too, so the rule
// does not rest on how a Kiro build splits a command. A bare PowerShell
// grouping is the terminal guard's (aidlcCodeArgumentHazard in the Kiro IDE
// adapter).
// An AI-DLC command holding one asks the person: the allow above names one
// command, and such a form would stretch it to another. The asks start with
// the same AI-DLC prefix as the persona deny (riskyFormDenyLines), so the
// person's own commands (a build, a test, a probe, with their redirects and
// chains) meet no AI-DLC rule: Kiro's own rules and their Always allow decide
// them (#2199). The conductor (agents/aidlc-aidlc.md) carries the same list; t148
// checks every agent; the native release spells the prefix `aidlc`
// (rewriteKiroNativeAllowlists in scripts/package.ts).
const SHELL_FORM_ASKS = RISKY_SHELL_FORMS.map((form) => `bun .kiro/tools/aidlc*${form}*`);

// A persona's own tools and permissions are enforced only when the conductor
// dispatches through invoke_sub_agent (IDE) or orchestrate_subagent (CLI); the
// conductor's tools list selects those (agents/aidlc-aidlc.md). On that path its
// shell allow is not applied, the conductor's is (delegate-shell-deny.ts); the
// allow still serves a persona the person selects directly. tools is enforced on
// every dispatch path. includeMcpJson gives a persona every server in the
// person's workspace and user mcp.json; no rule allows an MCP call, so each
// one asks.
function personaFrontmatter(agent: string): string[] {
  const writePaths = agent === "aidlc-composer-agent" ? [composerProposalPath] : spacePaths;
  // Engine-owned trees are never a persona's to write; a deny beats every allow.
  return [
    `tools: ["read", "write", "shell"]`,
    "includeMcpJson: true",
    // A sub-agent with no `file://` of its own loads the conductor's whole
    // skill (Kiro's agent configuration reference, "resources" field), so each
    // helper declares the shared files its knowledge preflight names.
    "resources:",
    ...sharedKnowledgeResources(join(import.meta.dir, "..", "..", "core"), ".kiro").map((uri) => `  - "${uri}"`),
    "permissions:",
    "  rules:",
    "    - capability: shell",
    "      effect: allow",
    "      match:",
    `        - "bun .kiro/tools/aidlc-*"`,
    // Every engine command goes through the dispatcher, which the hyphen
    // pattern above does not reach. Its engine namespace only: the public
    // verbs that change the machine's install keep asking, as on native.
    `        - "bun .kiro/tools/aidlc.ts engine *"`,
    // A read-only version check the personas run before a project's tests;
    // the tests themselves keep asking.
    `        - "bun --version"`,
    // The conductor's asks: changing a setting and running a hook adapter
    // stay the person's to approve, whichever agent runs them.
    "    - capability: shell",
    "      effect: ask",
    "      match:",
    `        - "bun .kiro/tools/aidlc.ts engine config set *"`,
    `        - "bun .kiro/tools/aidlc.ts engine adapter *"`,
    ...quoted(SHELL_FORM_ASKS),
    ...(copyShellDeny.get(agent) ?? []),
    "    - capability: fs_read",
    "      effect: allow",
    "      match:",
    `        - "**"`,
    "    - capability: filesystem",
    "      effect: allow",
    "      match:",
    ...quoted(writePaths),
    "    - capability: fs_write",
    "      effect: deny",
    "      match:",
    `        - ".kiro/**"`,
    `        - "aidlc/.aidlc-sessions/**"`,
    `        - "aidlc/.aidlc-engine/sessions/**"`,
    // The person's words kept for a stage gate's Request Changes.
    `        - "aidlc/spaces/*/intents/*/.aidlc-engine/gate-words/**"`,
  ];
}

// The one Kiro IDE step for AI-DLC that is not running in this window, word
// for word wherever it appears (doctor, the refusals, the missed-reply line).
const KIRO_IDE_TRUST_STEP =
  "In Kiro IDE, trust this folder: choose Trust Folder & Continue when Kiro asks whether you " +
  "trust it, or select Manage on the Restricted Mode banner, then Trust. Then run Developer: " +
  "Reload Window from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), and say " +
  "carry on.";

// The same step outside Kiro IDE, for Kiro CLI and an ACP client on this tree.
// A restart after a start on the wrong engine can be the folder's first v3
// start, where Kiro CLI 2.33.0 or later first asks whether to trust it. Single
// quotes: the agent shows this step inside a double-quoted line.
const KIRO_CLI_RESTART =
  "In Kiro CLI, quit Kiro and start `kiro-cli --v3` again in this folder (if Kiro asks whether you " +
  "trust this workspace and you know what is in this folder, choose 'Trust, continue')";
const KIRO_ACP_CLIENT = "If you drive Kiro from an ACP client, the AI-DLC guide for Kiro names what that client must send.";
const KIRO_CLI_ACP_STEP = `${KIRO_CLI_RESTART}. ${KIRO_ACP_CLIENT}`;

// A restarted Kiro CLI is a new chat, where the entry carries the work on, so
// the person is told to type it there. In the agent's own step when the hooks
// never ran, the engine fills it with the id it kept the stopped command under
// (`<entry> --request <id>`), before a workflow or inside one; doctor and the
// Plan Approval refusal fill the bare entry. The missed-reply line is shown
// unfilled, so <entry> stays out of the constant it shares.
const KIRO_CLI_ACP_RESTART_STEP = `${KIRO_CLI_RESTART}, then type <entry> to carry on. ${KIRO_ACP_CLIENT}`;

// The words the agent relays when the person's answer was not recorded. Nothing
// brings that answer back after the step the line names, so the question can
// come again; a message sent after the step can still answer it.
const ANSWER_NOT_RECORDED = "Your answer was not recorded, so you may be asked for it again.";

// Inside Kiro IDE: its agent's own commands carry TERM_PROGRAM=kiro, its hooks
// VSCODE_IPC_HOOK and VSCODE_PID and no TERM_PROGRAM (measured live on Kiro IDE
// 1.2.37, #2167). Another TERM_PROGRAM rules Kiro IDE out: Kiro CLI started from
// VS Code's terminal has TERM_PROGRAM=vscode beside VS Code's own VSCODE_PID.
const KIRO_IDE_AGENT_SHELL = ["TERM_PROGRAM=kiro", "VSCODE_IPC_HOOK", "VSCODE_PID"];

// The next step `aidlc config` prints, in two parts per host so both orders
// (Kiro IDE first, or Kiro CLI first in cliFirst) say the same words.
const KIRO_IDE_OPEN_REST =
  "; if the Restricted Mode banner shows at the top of the window and you know what is in this folder, " +
  "select Manage on it, then Trust; run `Developer: Reload Window` from the Command Palette (Ctrl+Shift+P, " +
  "or Cmd+Shift+P on macOS), choose the aidlc agent in the chat panel's agent picker, then run `/aidlc --doctor`";
const KIRO_IDE_OPEN = `open this project in Kiro IDE${KIRO_IDE_OPEN_REST}`;
const KIRO_CLI_START = "start `kiro-cli --v3` in the project";
const KIRO_CLI_START_REST =
  "; if Kiro asks whether you trust this workspace and you know what is in this folder, choose " +
  '"Trust, continue"; then run `/aidlc --doctor`';

// Doctor's Kiro IDE step when no hook has run yet, in both orders of notRunYet.
const KIRO_IDE_NOT_RUN_YET_TRUST =
  "choose Trust Folder & Continue when Kiro asks whether you trust it, or select Manage on the " +
  "Restricted Mode banner, then Trust. Then run Developer: Reload Window from the Command Palette " +
  "(Ctrl+Shift+P, or Cmd+Shift+P on macOS), send a message and run doctor again. If AI-DLC was " +
  "installed while Kiro IDE was open, quit Kiro IDE fully and reopen it instead: it keeps the PATH " +
  "it started with, so its hooks cannot find aidlc, and Reload Window does not change that.";

// What the agent does when Kiro is not running AI-DLC's hooks, before the one line it shows.
const KIRO_HOOKS_OFF_AGENT =
  "Kiro is not running AI-DLC's hooks in this folder. You cannot change that from inside the chat: " +
  "do not approve, retry, or ask the person to answer again.";

const manifest: HarnessManifest = {
  name: "kiro-ide",
  // One tree for Kiro IDE and Kiro CLI, so it is named after neither.
  productName: "Kiro",
  choiceNote: "Kiro IDE and Kiro CLI on its v3 engine",
  configNextStep: `${KIRO_IDE_OPEN} (in Kiro CLI, ${KIRO_CLI_START} instead${KIRO_CLI_START_REST})`,
  // Kiro IDE runs a folder's hooks and loads its aidlc agent only after the
  // folder is trusted and the window reloads; until then the first approval
  // gate cannot see the human's reply, so those steps come before the first
  // prompt. An untrusted folder opens in Restricted Mode: its banner offers
  // Manage, which opens the Workspace Trust page with the Trust button. Trust
  // lets the folder's hooks run commands, so it is offered for a known folder.
  firstRunSteps: [
    "1. Open this folder in Kiro IDE. If the Restricted Mode banner shows at the",
    "   top of the window and you know what is in this folder, select Manage on",
    "   it, then Trust.",
    '2. Run "Developer: Reload Window" from the Command Palette',
    "   (Ctrl+Shift+P, or Cmd+Shift+P on macOS) so Kiro loads the AIDLC hooks",
    "   and the aidlc agent.",
    "3. Choose the aidlc agent in the chat panel's agent picker.",
    '4. /aidlc "what you want built"  describe your first intent',
    "",
    "Using Kiro CLI instead? Start `kiro-cli --v3` in this folder. If Kiro asks",
    "whether you trust this workspace and you know what is in this folder,",
    'choose "Trust, continue". Then step 4.',
  ],
  // The same lines with Kiro CLI first, where a supported kiro-cli is on an
  // absolute PATH entry and setup runs outside Kiro IDE
  // (core/tools/aidlc-config-diagnostics.ts harnessCliLeads): someone who has
  // only Kiro CLI reads its step first, and Kiro IDE's after it. Doctor's copy
  // is hookActivation.notRunYetCliFirst.
  cliFirst: {
    env: KIRO_IDE_AGENT_SHELL,
    configNextStep: `${KIRO_CLI_START}${KIRO_CLI_START_REST} (in Kiro IDE, open this project instead${KIRO_IDE_OPEN_REST})`,
    firstRunSteps: [
      "1. Start `kiro-cli --v3` in this folder. If Kiro asks whether you trust",
      "   this workspace and you know what is in this folder, choose",
      '   "Trust, continue".',
      '2. /aidlc "what you want built"  describe your first intent',
      "",
      "Using Kiro IDE instead? Open this folder in Kiro IDE. If the Restricted",
      "Mode banner shows at the top of the window and you know what is in this",
      'folder, select Manage on it, then Trust. Run "Developer: Reload Window"',
      "from the Command Palette (Ctrl+Shift+P, or Cmd+Shift+P on macOS), choose",
      "the aidlc agent in the chat panel's agent picker, then step 2.",
    ],
  },
  // Kiro IDE has no CLI of its own to probe. Its integrated terminal sets
  // TERM_PROGRAM=kiro (captured from Kiro IDE 1.1.14 on Windows), and its git
  // askpass helper (VSCODE_GIT_ASKPASS_NODE) is the Kiro executable. A miss
  // only loses the default choice. KIRO_* variables are not a signal: that
  // terminal sets none, and Kiro CLI users set them in any shell.
  editorTerminalApp: "kiro",
  // Measured live: the only cause seen of Kiro IDE running no hooks is a
  // folder it has not been allowed to run commands in. Then every agent
  // command comes back with no output and exit code -1, so no AI-DLC message
  // can run; the agent's step sits in what it reads first (its orchestrator
  // skill). Trust takes effect only after a window reload: a trusted folder ran
  // no hook until Developer: Reload Window (measured 2026-10-05 on Kiro IDE
  // 1.1.14 from the Restricted Mode banner, and on 1.2.4 from both the banner
  // and Trust Folder & Continue), so every copy of the step names both.
  // Another agent in the picker did not stop the hooks. What an ACP client
  // must send to run hooks is in the AI-DLC guide for Kiro.
  hookActivation: {
    recovery: `${KIRO_IDE_TRUST_STEP} ${KIRO_CLI_ACP_RESTART_STEP}`,
    // Says what happened, that the question may come again, and gives the
    // person the step for the tool they are in, in fixed words the agent relays
    // without explaining why. Inside Kiro IDE that is the Kiro IDE step alone;
    // elsewhere Kiro CLI and an ACP client, which nothing tells apart, each get
    // their line. Kiro IDE's hooks carry VSCODE_IPC_HOOK and VSCODE_PID, but the
    // agent's own commands, where this refusal comes from, carry neither: they
    // carry TERM_PROGRAM=kiro (measured live on Kiro IDE 1.2.37, #2167).
    missedReply:
      "If the person already replied, that reply was not recorded. Do not ask them to answer again now. " +
      "Tell them exactly this, with nothing about why, then only the line below for the tool they are in: " +
      `"${ANSWER_NOT_RECORDED}" ${KIRO_CLI_ACP_STEP}`,
    missedReplyInHost: {
      env: KIRO_IDE_AGENT_SHELL,
      text:
        "If the person already replied, that reply was not recorded. Do not ask them to answer again now. " +
        `Tell them exactly this, with nothing about why: "${ANSWER_NOT_RECORDED} ${KIRO_IDE_TRUST_STEP}"`,
    },
    // hooks/aidlc-kiro-adapter.ts leaves a heartbeat on every chat message
    // before the first workflow, so doctor warns only while none exists.
    notRunYet:
      "This is expected before your first chat message here. If you already sent one, trust this " +
      `folder in Kiro IDE: ${KIRO_IDE_NOT_RUN_YET_TRUST} ${KIRO_CLI_RESTART}.`,
    notRunYetCliFirst: {
      env: KIRO_IDE_AGENT_SHELL,
      text:
        "This is expected before your first chat message here. If you already sent one in Kiro CLI, quit " +
        "Kiro and start `kiro-cli --v3` again in this folder (if Kiro asks whether you trust this " +
        "workspace and you know what is in this folder, choose 'Trust, continue'), then send a message " +
        `and run doctor again. If you sent it in Kiro IDE, trust this folder there: ${KIRO_IDE_NOT_RUN_YET_TRUST}`,
    },
    // A second cause, measured live on Kiro IDE 1.2.37 (#2167): a folder
    // trusted after Kiro opened it runs the agent's commands, but Kiro's agent
    // started with hooks off for the untrusted folder ("hooks.v2.execution
    // DisabledUntrustedWorkspace") and runs none, and offers no aidlc agent,
    // until Developer: Reload Window. The guard hook on the agent's own shell
    // command beats before the engine runs, even with its fence switched off,
    // so a record with no heartbeat proves it, and `next` stops with the step
    // instead of the person finding out at the first approval. Given both
    // lines, Kiro IDE's agent showed the Kiro CLI one there (live, 1.2.37), so
    // inside Kiro IDE, by the missed-reply line's signal, it gets its own alone.
    agentStep: `${KIRO_HOOKS_OFF_AGENT} Show the person this line: "${KIRO_CLI_ACP_RESTART_STEP}" Then end your turn.`,
    agentStepInHost: {
      env: KIRO_IDE_AGENT_SHELL,
      text: `${KIRO_HOOKS_OFF_AGENT} Show the person this line: "${KIRO_IDE_TRUST_STEP}" Then end your turn.`,
    },
  },
  // Kiro CLI v3 and Kiro IDE name the chat in the commands their agent runs
  // (KIRO_SESSION_ID; measured on Kiro IDE 1.2.37, #2167). Not TERM_PROGRAM=kiro:
  // Kiro IDE's own terminal sets it too, so a tool started there would read as Kiro.
  hostShell: { env: ["KIRO_SESSION_ID"] },
  // A clean chat for new work started beside other work. Kiro CLI has its own
  // command and opens on the aidlc agent; Kiro IDE opens a new chat on its
  // Default agent, so its step picks aidlc, told apart as the hook lines are.
  newChatStep: {
    text: "type /chat new, then <entry>",
    inHost: { env: KIRO_IDE_AGENT_SHELL, text: "open a new chat, pick the aidlc agent, then type <entry>" },
  },
  harnessDir: ".kiro",
  orchestratorSkillPath: ".kiro/skills/aidlc/SKILL.md",
  tierFlavor: "kiro",
  kiroLayout: "kas",
  rootIntegrations: [
    {
      path: ".gitignore",
      policy: "managed-block",
      marker: "gitignore",
      shared: "union",
      legacySignatures: {
        wholeFileHashes: [
          "sha256:648f12cb08d05e7bdf97ad4e69e36b7d2b76687d047811d58d196623fd9191bf",
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:e82d7773f981dabccc1a0a8a31dad4feb26c2af4a65cc7d686bb2a0581ce0ecb",
          // The variant shipped before the block listed aidlc.settings.local.json.
          "sha256:9dca2d16f38509dacc876574d67391f84476e9eea349c2f5250b0325895ce0b8",
          // The variant shipped with a generic template above the AI-DLC lines.
          "sha256:e0829e668399a331c6fda7c267e3983b56ee23029ce8d5520394e3e70cf7d21d",
          // The variant shipped with notes above each group of lines.
          "sha256:88d6960720e5cd14f848a5e93ba9a503322518fe180c4bf55bcc3a6b8c151394",
          // The variant shipped before AI-DLC wrote the memory text into the steering file.
          "sha256:28a69800dcac189aa2a976820db237b45bcf6dd7d7e6d4fae5c1603225b9957a",
          // The variant shipped before the block ignored aidlc/active-memory/ (the
          // engine's copy of the active space's method).
          "sha256:a21217e44700aa0d6e703ebb524c4e07a3c4c12f7097d1923034b10b9a6d0549",
          // The variant shipped before the block ignored aidlc/.aidlc-request-text/
          // (a request the engine has not read yet).
          "sha256:6c6ff7641c17829d77fdd023f340b938db11dcc26c734a0c452d5213f9bd19cf",
          // The variant shipped before the block ignored .kiro/agents/aidlc-scoped-review-*.md
          // (a review's reviewer copy).
          "sha256:f9d49a8c823df8174ea7d8a83209380202e5673b5ee8c1ff6b9cce90bcfd550e",
          // The variant shipped before the block ignored repos.local.json (one
          // person's own repo paths) or a Bolt worktree's metadata
          // (.aidlc/worktree-meta.json, .aidlc/base-source-listing.tsv).
          "sha256:e7c17271c65f778895fe75352413c03da8a3c37c37bca2b8bcb1c447f4c8b8f3",
          // The variant 2.11.4 shipped, before the block ignored repos.local.json.
          "sha256:0f3d8cce1070c43f883aeda63341bf00e7d689916ca5f810734784fedfd6009a",
        ],
      },
    },
    {
      path: "AGENTS.md",
      policy: "managed-block",
      marker: "agents",
      shared: "identical",
      legacySignatures: {
        wholeFileHashes: [
          "sha256:4d539288363565feb6cf1a8d2468d1aca4373d46d354936d89e609f9862b2b9f",
          "sha256:8159f54fcfe2a2ef807227cb12a3c83327e3851672ea47294812dde411f0de69",
          "sha256:8d59f353b5575abe6ee12e8abd5ac75f55461bd7307d677d64388c16690e5afa",
          "sha256:aef608b826a4993d47e3de98679a81abe4823c7c73556def4a339c5cb92999e7",
          "sha256:b58a882d1b56bbb5cdb9a3c356b1428eb8d2593f4a9ca22118b98ca7cd0bae9c",
          "sha256:c5d2188b046cd75d8cb7214f32faa85cbc1539cddda4a0fae9bfe8fad90c237c",
          "sha256:dead4d5ea47849f489e05baeae418d5d26efc6cd14dd2201351a474376f8efde",
          "sha256:e01ac1caf52a59d25faf859a03cfb65b803853c99298bbcbc80ef565e7628de6",
          // The pre-v2-sync shipped variant (2.6.123 merge changed the bytes).
          "sha256:990d80744904bfa3f9923b8a04bbb2e69b454154346915edca1e1a4ef7e31c07",
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:025c596b2f44b688a329d419b5cd39fd2ee2a6d6cae4e6491dc6cd0f663c04ea",
          "sha256:68be79dc053e88931557484ef37b7f63248cddcf02cb44db89c5bd2522980967",
          "sha256:6735312a6ece44f0ba65b949ede2a241669fa422db584dadb2a9ed57e4e43be7",
          // The 2.9.0 shipped variant (#1131 changed the onboarding record-dir shape).
          "sha256:94f27a88ddba31149876da0609e0eb9a36ce153f52f27898579c846daec2ff59",
          // The pre-neutral shipped variant (#1268 made the root block harness-neutral).
          "sha256:5f6f076a5a9d8a11e1078f568c9dee091f399d9999fae89e9dffa62d8697b797",
          // The variant shipped before the onboarding waited for the person to invoke AI-DLC.
          "sha256:6de1298dfa4c2b6916f66d372b844faf23481c8f258eedd595c1423dab8e106d",
          // Recognize the neutral root shipped with the Devin integration.
          "sha256:5eea099e95b5cb984486a7270e1f54deb8a0cc76ca0f2bd08ece6169469b8204",
          // The variant 2.11.3 shipped, whose Documentation section named this
          // repository's docs/ folder, before AI-DLC's own files moved into aidlc/.aidlc-engine/.
          "sha256:6d3bf5865f1836575715ea93d0042b9d08bcab918cc9a17a142848fe44e88bc7",
          // The variant 2.11.4 shipped, before AI-DLC's own files moved into aidlc/.aidlc-engine/.
          "sha256:04d7ca868197529d9839b62c902870157743c93a6c7fd134bcebcccc8a1d263f",
          // The root shipped by the Devin fork before the 2.12 merge.
          "sha256:689ca09d4083028df685e6ca4cb191a0d85497a6acf46b90b89f5d0818706e01",
          // The root shipped by upstream 2.12.
          "sha256:2aca14c7a5b75f3a4a12192b1e760f8b91b2287244f0d45aa7c4f947ed9d1e3e",
        ],
      },
    },
  ],
  // Same core projection as kiro CLI.
  coreDirs: [
    { src: "tools", dst: "tools" },
    { src: "aidlc-common", dst: "aidlc-common" },
    { src: "knowledge", dst: "knowledge" },
    { src: "sensors", dst: "sensors" },
    { src: "scopes", dst: "scopes" },
    { src: "agents", dst: "agents" },
    { src: "hooks", dst: "hooks" },
    { src: "skills/aidlc-session-cost", dst: "skills/aidlc-session-cost" },
    { src: "skills/aidlc-replay", dst: "skills/aidlc-replay" },
    { src: "skills/aidlc-outcomes-pack", dst: "skills/aidlc-outcomes-pack" },
    { src: "skills/aidlc-issue-report", dst: "skills/aidlc-issue-report" },
    { src: "skills/aidlc-knowledge", dst: "skills/aidlc-knowledge" },
  ],

  // Authored surfaces. Persona Markdown files are core projections.
  harnessFiles: [
    { src: "skills/aidlc/SKILL.md", dst: "skills/aidlc/SKILL.md" },
    { src: "skills/aidlc/workflow.md", dst: "skills/aidlc/workflow.md" },
    { src: "skills/aidlc/question-rendering.md", dst: "skills/aidlc/question-rendering.md" },
    { src: "skills/aidlc/composer.md", dst: "skills/aidlc/composer.md" },
    { src: "skills/aidlc/tables.md", dst: "skills/aidlc/tables.md" },
    // The reference form; the packager writes the shipped memory's text over
    // it, as the engine does with the project's own memory for every chat.
    { src: "steering/aidlc-active-memory.md", dst: "steering/aidlc-active-memory.md" },
    // The conductor file sorts before the aidlc-*-agent.md helpers ("aidlc-ai"
    // before "aidlc-ar"): Kiro lists agents in file-name order, agents before
    // skills, so Kiro's `/` menu and the picker show `aidlc` first and a bare
    // `/aidlc` + Enter stays `/aidlc`. It ends in no -agent.md, so nothing that
    // selects the personas by that suffix takes it for one; its `display_name:`
    // is for the 2.11.0 agent loader, which claims every aidlc-*.md file and
    // validates a refresh's projection before the new tools are in place.
    { src: "agents/aidlc-aidlc.md", dst: "agents/aidlc-aidlc.md" },
    { src: "settings/cli.json", dst: "settings/cli.json" },
    { src: "hooks/aidlc-kiro-adapter.ts", dst: "hooks/aidlc-kiro-adapter.ts" },
    { src: "hooks/aidlc-kiro-tool-names.ts", dst: "hooks/aidlc-kiro-tool-names.ts" },
    // Kiro IDE shows a card for every hook run, so one registration runs the two
    // hooks for each message and another the four tool-call checks (#2022). What
    // ran after a write or a command is done by the next card (catch-up).
    { src: "hooks/aidlc-record-human-turn.json", dst: "hooks/aidlc-record-human-turn.json" },
    { src: "hooks/aidlc-guard-tool-call.json", dst: "hooks/aidlc-guard-tool-call.json" },
    { src: "hooks/aidlc-log-subagent.json", dst: "hooks/aidlc-log-subagent.json" },
    // No session-end registration: Kiro's Stop trigger fires at the end of every
    // assistant turn (not at conversation close) on both surfaces, so a
    // registration would append a spurious SESSION_ENDED between prompts.
    // session-end stays unregistered until Kiro exposes a genuine session-end
    // event.
    { src: "hooks/aidlc-session-start.json", dst: "hooks/aidlc-session-start.json" },
    { src: "hooks/aidlc-continue-workflow.json", dst: "hooks/aidlc-continue-workflow.json" },
    // Project-root .gitignore (beside .kiro/, not inside it) — same workspace-layout
    // committed-vs-ignored split as the Kiro CLI tree: per-user cursors + machine-local
    // runtime ignored, the shared work (memory/codekb/registry/state/audit shards/
    // artifacts) committed. Authored as dot-gitignore so it does not act as a live
    // ignore inside harness/kiro-ide/; projectRoot routes it to dist/kiro-ide/.gitignore
    // + the --check determinism guard. (Kiro IDE DOES support a promptSubmit seam (the
    // human-turn mint hook) and a preToolUse seam (the exit-2 human-presence hard
    // block) - both spike-proven on the IDE; the latch lines describe what is wired,
    // not a platform limit.)
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
  ],

  // Delegated capabilities come from persona Markdown frontmatter. tools binds
  // on every dispatch path; permissions bind only on the invoke_sub_agent /
  // orchestrate_subagent path the conductor selects (the shell allow aside,
  // see delegate-shell-deny.ts). The allows are autoapprovals: unmatched operations
  // still ask rather than being denied.
  // Delegates intentionally receive no subagent tool, so nested delegation
  // remains unavailable.
  frontmatterAdditions: DELEGATION_AGENTS.map((agent) => ({
    file: `agents/${agent}.md`,
    lines: personaFrontmatter(agent),
  })),
  pluginAgentFrontmatter: personaFrontmatter(PLUGIN_AGENT),
  // The native release keys the persona shell deny on the `aidlc engine`
  // routes its conductor allow covers (delegate-shell-deny.ts), one rule per
  // distinct persona deny.
  nativeReplacements: [...new Map([...copyShellDeny].map(([agent, lines]) => [lines.join("\n"), agent])).entries()]
    .map(([from, agent]) => ({
      from,
      to: [
        ...shellDenyLines(nativeDelegateShellDeny(agent)),
        ...riskyFormDenyLines(["aidlc"]),
      ].join("\n"),
    })),

  onboarding: { dst: "AGENTS.md", projectRoot: true, harnessDst: "steering/aidlc-onboarding.md", fills: onboardingFills },

  rulesRename: "steering",

  emit: null,

  // Folder-drop with a v2 SessionStart registration under .kiro/hooks/. Kiro
  // has no host plugin store, but Kiro IDE 1.x and Kiro CLI v3 both execute
  // this JSON schema.
  plugin: { manifestDir: ".kiro-plugin", kind: "kiro-ide" },
};

export default manifest;
