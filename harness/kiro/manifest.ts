// harness/kiro/manifest.ts — the Kiro CLI distribution row.
//
// Projects the harness-neutral core/ tree into dist/kiro/.kiro/, plus Kiro's
// authored shell surfaces (orchestrator skill, agent JSON configs, the stdin
// adapter hook, settings/cli.json, AGENTS.md). Mirrors the proven
// package-kiro.ts spike, generalized onto the unified packager.
//
// Kiro specifics vs Claude:
//   - token → .kiro
//   - rules/ → steering/ (Kiro auto-loads steering; rules ARE the always-on
//     layer)
//   - the orchestrator skill is per-harness (authored here, NOT core), so it
//     is NOT in coreDirs — only the 3 session skills are.
//   - agents/ is MIXED: the persona .md files are core (copied + rules rename
//     n/a), the Kiro-native agent .json configs are authored (harnessFiles).
//   - hooks/ is MIXED: core hook bodies are copied; the one authored
//     aidlc-kiro-adapter.ts stdin shim is a harnessFile.
//   - AGENTS.md lands at the PROJECT ROOT (dist/kiro/AGENTS.md), outside .kiro/.

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import onboardingFills from "./onboarding.fills.ts";

// The personas with an agent JSON below. Kiro CLI's 3.0 engine also loads each
// one's prompt .md as an agent of the same name, and a dispatch runs that one
// (#1394): its frontmatter carries the tools the JSON grants on v2.
const PERSONA_AGENTS = [
  "aidlc-architect-agent",
  "aidlc-developer-agent",
  "aidlc-product-lead-agent",
  "aidlc-architecture-reviewer-agent",
  "aidlc-composer-agent",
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

// The Kiro IDE row's tools and MCP lines, without its permissions: on v2 the
// JSON still decides, and the .md is only its prompt. A plugin's agent has no
// JSON here, so on v2 it is not dispatched; on v3 these lines are its tools.
const PERSONA_PROMPT_LINES = [`tools: ["read", "write", "shell"]`, "includeMcpJson: true"];

// The person's ways back when Kiro CLI runs on v3 with this tree's agent files
// not upgraded (hookActivation's comment says what was measured).
const KIRO_V3_WAYS_BACK =
  "type /upgrade-agent and choose the workspace agents, then quit Kiro and start `kiro-cli --v3` again " +
  "in this folder; or, to switch this project to Kiro, quit Kiro, run `{{INVOKE}} config --harness kiro` " +
  "in a terminal in this folder and, once it has finished, start `kiro-cli --v3`; or quit Kiro and start " +
  "it again in this folder with: kiro-cli --v2 --agent aidlc (Kiro CLI 2.21.4 or later; for an older one, " +
  "see the AI-DLC Kiro CLI guide)";

const manifest: HarnessManifest = {
  name: "kiro",
  productName: "Kiro CLI",
  // This tree's agents are built for Kiro CLI's v2 engine; the kiro-ide tree,
  // listed as Kiro, is the one for Kiro IDE and Kiro CLI on v3.
  choiceName: "Kiro CLI (V2)",
  configNextStep: "run `kiro-cli --v2` (Kiro CLI 2.21.4 or later; for an older one, see the AI-DLC Kiro CLI guide), then `/aidlc --doctor`",
  // This tree registers its hooks in the agent JSON `hooks` block, which Kiro
  // CLI's v2 engine runs while the aidlc agent is active. The v3 engine (KAS)
  // does not run that file as shipped: measured on kiro-cli 2.21.1 over ACP for
  // #1487, v2 7 heartbeats and a HUMAN_TURN, `--agent-engine v3` none. Kiro's
  // own upgrade rewrites the agent JSON into a universal format whose hooks v3
  // runs and v2 still runs (measured on kiro-cli 2.23.1), keeping each original
  // as `<name>.json.bak`. From Kiro CLI 2.37 a v3 start makes that upgrade by
  // itself unless `chat.enableAutoAgentUpgrade` is false in the person's own
  // Kiro settings: on kiro-cli 3.1.0 `kiro-cli --v3` rewrote all 15 agent files
  // before "Trust this workspace?" was answered, and the hooks then ran on v3.
  // With the setting false the files stay, Kiro shows `agent "aidlc" needs
  // upgrading for this agent engine, using "default"` at launch, and
  // `/upgrade-agent` upgrades them for the next start (the same chat stays on
  // Kiro's default agent). `kiro-cli acp --agent-engine v3` upgraded nothing
  // and started on Kiro's default agent. The advice names v2 rather than "the
  // default": a user setting (`chat.agentEngine`) or a later Kiro release can
  // make v3 the default, and `kiro-cli --help` already calls v2 "the pre-3.0
  // default".
  // `--v2` exists from Kiro CLI 2.21.4. A plain `kiro-cli` follows the person's
  // own engine setting, which may choose v3, so the start lines name the
  // engine; the spellings for older releases are in the Kiro CLI guide's
  // Prerequisites, so each line stays one command.
  // Measured live: with another agent picked, `/agent` and aidlc bring the
  // hooks back in the same chat. On v3 with the files not upgraded `/agent`
  // cannot: aidlc is not in its list (kiro-cli 3.1.0), and Kiro's own
  // needs-upgrading line shows only on its launch screen, which the agent does
  // not see (it showed the `/agent` line there). So every line gives the person
  // both steps, keyed to what they see in that list, and the ways back from v3:
  // Kiro's upgrade and a start on v3, the switch to Kiro (the tree made for
  // v3), or a start on v2. The packager fills `{{INVOKE}}` with the install's
  // own command. Its execute_bash hooks (review-freeze, plan-approval-guard)
  // beat in the record before each engine command, ahead of their own off
  // switches.
  // The prompt adapter runs the human-turn hook on every message, which leaves
  // a heartbeat before the first workflow too.
  hookActivation: {
    recovery:
      "In Kiro CLI, type /agent and pick aidlc, then carry on. If aidlc is not in that list, Kiro is on its " +
      `v3 engine with this project's agent files not upgraded: ${KIRO_V3_WAYS_BACK}. From an ACP client, start ` +
      "`kiro-cli acp --agent-engine v2`; or switch this project to Kiro with `{{INVOKE}} config --harness kiro` " +
      "in a terminal in this folder and start `kiro-cli acp --agent-engine v3` with Kiro's client hooks " +
      "turned on (the AI-DLC guide for Kiro names them).",
    // A session without the aidlc agent runs none of these hooks, even after
    // an earlier session did, so the person's reply can go unrecorded. Measured
    // live: with the hooks running, a reply typed to another agent picked in
    // /agent is never recorded, and `/agent` and aidlc are the way back. On v3
    // with the agent files not upgraded, an earlier v2 session's heartbeat
    // sends this text, not agentStep, and the ways back are those of agentStep.
    missedReply:
      "If the person already replied, that reply was not recorded for this question. Tell them exactly this, " +
      "with nothing about why: \"Your answer didn't reach AI-DLC. Type /agent and pick aidlc, then give it once " +
      `more. If aidlc is not in that list, ${KIRO_V3_WAYS_BACK}, and give it there."`,
    notRunYet:
      "This is expected before your first Kiro CLI chat in this folder. If you already started one, type /agent " +
      `and pick aidlc; if aidlc is not in that list, ${KIRO_V3_WAYS_BACK}. Then run doctor again.`,
    agentStep:
      "Kiro is not running this project's aidlc agent in this session. You cannot change that " +
      "from inside it: do not approve, retry, or ask the person to answer again. Show the person this " +
      `line: "Type /agent and pick aidlc, then carry on. If aidlc is not in that list, ${KIRO_V3_WAYS_BACK}, ` +
      'and type <entry> there to carry on." Then end your turn.',
  },
  // Kiro CLI names the chat in every command its agent runs (KIRO_SESSION_ID).
  hostShell: { env: ["KIRO_SESSION_ID"] },
  // A clean chat for new work started beside other work: Kiro CLI's own
  // command, which keeps the old chat for /chat resume (the Kiro CLI guide).
  newChatStep: { text: "type /chat new, then <entry>" },
  harnessDir: ".kiro",
  orchestratorSkillPath: ".kiro/skills/aidlc/SKILL.md",
  tierFlavor: "kiro",
  kiroLayout: "agent-v1",
  // Kiro CLI starts a hook as `"powershell" -Command "<command>"` on Windows and
  // `/bin/bash -c "<command>"` on Linux (measured on kiro-cli 2.34.0), and it
  // stops a tool call only on exit 2. Windows PowerShell's -Command hands back
  // 1 for every native exit code but 0 and 1, so without this no refusal
  // stopped anything there. `exit $LASTEXITCODE` is PowerShell's own way to
  // keep the code; in bash the unset variable leaves a plain `exit`, which
  // keeps the last command's status. tests/unit/t-kiro-hook-exit-code.test.ts
  // runs a refusal both ways.
  hookCommandSuffix: "; exit $LASTEXITCODE",
  rootIntegrations: [
    {
      path: ".gitignore",
      policy: "managed-block",
      marker: "gitignore",
      shared: "union",
      legacySignatures: {
        wholeFileHashes: [
          "sha256:83449fdda4644b319cbea5dcbde11919722b5dd6761f4edb4caf0e0e53dc9c6b",
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:469dbf89f83865b58b2ae4c51dd2f2fe51fd80a9e2033bfb233688141d0cf632",
          // The variant shipped before the block listed aidlc.settings.local.json.
          "sha256:af1b98a4b8c0e288aa8177655495b4a65220dbed2e149a67780aff1e8f379c9d",
          // The variant shipped with a generic template above the AI-DLC lines.
          "sha256:2f413414992c405c11a8bccb230574c2f58cec8fd2906cd37b7cd62bb33a97d8",
          // The variant shipped with notes above each group of lines.
          "sha256:f08d78b3e456c3a7cd7c998196c9bf6d59d24900e2ccf78cf30a1b189e766c2c",
          // The variant shipped before the block ignored aidlc/active-memory/ (the
          // engine's copy of the active space's method).
          "sha256:28a69800dcac189aa2a976820db237b45bcf6dd7d7e6d4fae5c1603225b9957a",
          // The variant shipped before the block ignored aidlc/.aidlc-request-text/
          // (a request the engine has not read yet).
          "sha256:99b4560aa1bd95f26077eb69a0c6c2a40f81146a212e70d876c27bb84f2b1789",
          // The variant shipped before the block ignored repos.local.json (one
          // person's own repo paths) or a Bolt worktree's metadata
          // (.aidlc/worktree-meta.json, .aidlc/base-source-listing.tsv).
          "sha256:6df8b41c1c9011d8b6d386d389f96bbfa27812386f434103c260bf58641d6b5d",
          // The variant shipped before the block ignored aidlc/.aidlc-forwarding-latch
          // (the name earlier releases wrote the hook's forwarding latch under).
          "sha256:91f5070ac1b7f2effcf608447a67261ab00dd92495385bf2277b53ca1723c6f0",
          // The variant 2.11.4 shipped, before the block ignored repos.local.json.
          "sha256:d0d2e38fbc662a86e2c8e3047ace37df838b9652710c6d6ae01232c8a6180422",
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
          "sha256:4f7133cc1a9bb1243245c25c28fad57c3660b35e251ea36cea3aa2db431bf55f",
          "sha256:992307cc3fac05d81958851b2ca51db3723fea604c8d2636814ef9b2e9f7a848",
          "sha256:b886d5b375f9ebc33ef206c4f6ad20630a13eb83d0f5838e9f71f483c040f362",
          "sha256:c6796d512752c8f4aa927c9de3fb794e3432f62dd85b77fe3da1101d90aa5a0b",
          "sha256:cd7c66ba1bdd67af0be6203a1d8928efc01733ef196201003e914051d1309a28",
          "sha256:e01ac1caf52a59d25faf859a03cfb65b803853c99298bbcbc80ef565e7628de6",
          "sha256:e3de4a295f9b9404b40678c28c0773ae432ac8d4aeacc07613ecfcdfbb4c866b",
          "sha256:e85a5d7ce13b676282dc99572f89c81256f2dada50b1881f4c9641e61339f5a4",
          // The pre-v2-sync shipped variant (2.6.123 merge changed the bytes).
          "sha256:67a57eddd94d613590d34ec2d0181398123d9e2d9f6382eb36c62233ce02b6f9",
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:3aea80a2afde8bb2a222b329bcfc2855b4207a53f7fbfbc3abbfb4aadbafc53b",
          "sha256:1abeb3cb19943bc1537c413dc45298c43a14ce7544444c88c13b53ea48a607a6",
          "sha256:ecb68f08789258e77c81488e98dd1632b607b567a2424311c4dcdc30ce3e768f",
          // The 2.9.0 shipped variant (#1131 changed the onboarding record-dir shape).
          "sha256:9ad7daa07cbafe9f149311b679281eecd991d2ec77787fc7751226ea0622522b",
          // The pre-neutral shipped variant (#1268 made the root block harness-neutral).
          "sha256:c8777a03505f11dcbb4fb339fef1a8072d9d2500ce401b69a06073b523ea2c67",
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

  // Same core projection as claude, EXCEPT: rules→steering, and the
  // orchestrator skill (skills/aidlc/) is authored, not core.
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

  // Authored Kiro shell surfaces. These carry literal `.kiro` (harness-specific
  // by construction); they are .md/.json/.ts copied verbatim (the .md token
  // substitution is a no-op on them — no {{HARNESS_DIR}} token present).
  harnessFiles: [
    { src: "skills/aidlc/SKILL.md", dst: "skills/aidlc/SKILL.md" },
    { src: "skills/aidlc/question-rendering.md", dst: "skills/aidlc/question-rendering.md" },
    { src: "skills/aidlc/composer.md", dst: "skills/aidlc/composer.md" },
    { src: "skills/aidlc/tables.md", dst: "skills/aidlc/tables.md" },
    { src: "agents/aidlc.json", dst: "agents/aidlc.json" },
    { src: "agents/aidlc-architect-agent.json", dst: "agents/aidlc-architect-agent.json" },
    { src: "agents/aidlc-developer-agent.json", dst: "agents/aidlc-developer-agent.json" },
    { src: "agents/aidlc-product-lead-agent.json", dst: "agents/aidlc-product-lead-agent.json" },
    { src: "agents/aidlc-architecture-reviewer-agent.json", dst: "agents/aidlc-architecture-reviewer-agent.json" },
    { src: "agents/aidlc-composer-agent.json", dst: "agents/aidlc-composer-agent.json" },
    // Ensemble collaborator configs (2.5.0 roster closure): lean read+shell
    // delegation targets so any stage can flip to an ensemble topology here.
    { src: "agents/aidlc-product-agent.json", dst: "agents/aidlc-product-agent.json" },
    { src: "agents/aidlc-design-agent.json", dst: "agents/aidlc-design-agent.json" },
    { src: "agents/aidlc-delivery-agent.json", dst: "agents/aidlc-delivery-agent.json" },
    { src: "agents/aidlc-aws-platform-agent.json", dst: "agents/aidlc-aws-platform-agent.json" },
    { src: "agents/aidlc-compliance-agent.json", dst: "agents/aidlc-compliance-agent.json" },
    { src: "agents/aidlc-devsecops-agent.json", dst: "agents/aidlc-devsecops-agent.json" },
    { src: "agents/aidlc-quality-agent.json", dst: "agents/aidlc-quality-agent.json" },
    { src: "agents/aidlc-pipeline-deploy-agent.json", dst: "agents/aidlc-pipeline-deploy-agent.json" },
    { src: "agents/aidlc-operations-agent.json", dst: "agents/aidlc-operations-agent.json" },
    { src: "hooks/aidlc-kiro-adapter.ts", dst: "hooks/aidlc-kiro-adapter.ts" },
    { src: "hooks/aidlc-record-human-turn.kiro.hook", dst: "hooks/aidlc-record-human-turn.kiro.hook" },
    { src: "hooks/aidlc-plan-approval-guard.kiro.hook", dst: "hooks/aidlc-plan-approval-guard.kiro.hook" },
    { src: "settings/cli.json", dst: "settings/cli.json" },
    { src: "settings/mcp.json", dst: "settings/mcp.json" },
    // Project-root .gitignore (beside .kiro/, not inside it) — re-rooted under
    // aidlc/spaces/* for the workspace layout (SEED): cursors + machine-local
    // runtime ignored, the shared work (memory/codekb/registry/state/audit
    // shards/artifacts) committed. Net-new for Kiro — it shipped none before.
    // Authored as dot-gitignore so it does not act as a live ignore inside
    // harness/kiro/. projectRoot routes it to dist/kiro/.gitignore + the --check
    // determinism guard.
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
  ],

  frontmatterAdditions: PERSONA_AGENTS.map((agent) => ({
    file: `agents/${agent}.md`,
    lines: PERSONA_PROMPT_LINES,
  })),
  pluginAgentFrontmatter: PERSONA_PROMPT_LINES,

  // Neutral root guidance is shared; native setup is loaded through agent resources.
  onboarding: { dst: "AGENTS.md", projectRoot: true, harnessDst: "steering/aidlc-onboarding.md", fills: onboardingFills },

  // rules/ → steering/ (applied after the token substitution, anchored).
  rulesRename: "steering",

  // Kiro ships no per-shell emissions — all its surfaces are authored files.
  emit: null,

  // Kiro has no host plugin store — AIDLC plugins arrive by folder-drop and use
  // the explicit composer. Kiro CLI's v2 engine reads hooks only from the
  // agent configs. Its v3 engine (KAS) does not run the agent configs as
  // shipped, nor the two `.kiro.hook` files projected above (measured on
  // kiro-cli 2.21.1; see #1487); it runs the agent configs' hooks once Kiro has
  // upgraded them (hookActivation's comment). Kiro CLI v3 is served by the
  // kiro-ide distribution.
  plugin: { manifestDir: ".kiro-plugin", kind: "kiro" },
};

export default manifest;
