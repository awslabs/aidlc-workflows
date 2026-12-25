// harness/antigravity/manifest.ts — the Antigravity distribution row.
//
// Projects core/ into dist/antigravity/.aidlc/ and defers Antigravity-native
// discovery surfaces to emit.ts (.agents/skills/, .agents/hooks.json, and
// .agents/rules/aidlc-onboarding.md). The root AGENTS.md stays neutral and
// byte-identical to Codex, Cursor, Kiro, Kiro IDE, and opencode so
// multi-harness repositories never conflict.

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import emit from "./emit.ts";
import onboardingFills from "./onboarding.fills.ts";

const manifest: HarnessManifest = {
  name: "antigravity",
  productName: "Antigravity",
  configNextStep: "open this project in Antigravity (or run `agy`), then run `/aidlc --doctor`",
  hookActivation: {
    recovery:
      "Confirm `.agents/hooks.json` is present and valid JSON in <folder>, start a new " +
      "conversation in Antigravity, then type <entry>.",
    notRunYet:
      "This is expected before your first Antigravity conversation in this folder. If you " +
      "already started one, confirm `.agents/hooks.json` is present and valid JSON, start a " +
      "new conversation, and run doctor again.",
  },
  // Antigravity sets these in every command its agent runs (observed live on agy 1.6.1).
  hostShell: { env: ["ANTIGRAVITY_AGENT", "ANTIGRAVITY_CONVERSATION_ID"] },
  newChatStep: { text: "start a new conversation, then type <entry>" },
  harnessDir: ".aidlc",
  orchestratorSkillPath: ".agents/skills/aidlc/SKILL.md",
  tierFlavor: "antigravity",
  rootIntegrations: [
    {
      path: ".gitattributes",
      policy: "managed-block",
      marker: "gitattributes",
      shared: "union",
      legacySignatures: {
        wholeFileHashes: [
          "sha256:ca91269f1b3ad2b7c6ba5b615caa1b49b052aa2f049051362734b41e07a39d79",
        ],
      },
    },
    {
      path: ".gitignore",
      policy: "managed-block",
      marker: "gitignore",
      shared: "union",
      legacySignatures: {
        wholeFileHashes: [
          "sha256:f52e6097d36c2e5bc199a2529469a4c6e7c507f7960f94a0b2b46f9aeee60e56",
          "sha256:1a25bf94915b9f1c67136cfb36f5c82c03c6f6540deddd2af9e760e0f93069df",
          "sha256:a739ce7cf309c603b4c962313a53cb2a238888b73c204a86f928cd61dcb3e548",
          "sha256:d23129d2d4de49fdd943b9966c2995cc5064b365a2741c8b4a8f50c0facf2c1a",
          "sha256:a2fb9d52cb1ad3a360d7abdaddabb6920965b6b1a7acceb14881ad93b4975bbe",
          "sha256:2091d36da7f7306179da27227857564334f3a455327f365984db6c94a4cc6412",
          "sha256:0ece34fe64acc940324082a0ed97621ff2472ddc0e611e745a6d7388e532fcea",
          "sha256:6c5a7b3d0059a0fe5067de62e20fb2733215ee43391cdadec3206b6fd05fe6d6",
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
          "sha256:d791057d6b667517197a450bc6ba633c36e148d62e09c90a8992d787c914a44f",
          "sha256:d86a61b7376772dcc7afdaefd63ce185f99d9c32d0e455668cf3b52f91a13d40",
          "sha256:db6e65ed85d6b47ca47d72b5a323ddc4dca76d021cce92591c1a28b26d9f237a",
          "sha256:c5b990429fe6dfa084d58fc592d1d22c1170cc35aa98f9cbb2c82b9924520eda",
          "sha256:6de1298dfa4c2b6916f66d372b844faf23481c8f258eedd595c1423dab8e106d",
          "sha256:6d3bf5865f1836575715ea93d0042b9d08bcab918cc9a17a142848fe44e88bc7",
          "sha256:04d7ca868197529d9839b62c902870157743c93a6c7fd134bcebcccc8a1d263f",
          "sha256:2aca14c7a5b75f3a4a12192b1e760f8b91b2287244f0d45aa7c4f947ed9d1e3e",
        ],
      },
    },
  ],

  coreDirs: [
    { src: "tools", dst: "tools" },
    { src: "aidlc-common", dst: "aidlc-common" },
    { src: "knowledge", dst: "knowledge" },
    { src: "sensors", dst: "sensors" },
    { src: "scopes", dst: "scopes" },
    { src: "agents", dst: "agents" },
    { src: "hooks", dst: "hooks" },
  ],

  harnessFiles: [
    { src: "hooks/aidlc-antigravity-adapter.ts", dst: "hooks/aidlc-antigravity-adapter.ts" },
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
  ],

  // Neutral root AGENTS.md is shared byte-identically; native setup lands in
  // .aidlc/onboarding.md and emit.ts copies it into .agents/rules/ for discovery.
  onboarding: {
    dst: "AGENTS.md",
    projectRoot: true,
    harnessDst: "onboarding.md",
    fills: onboardingFills,
  },

  rulesRename: null,
  runnerFrontmatterAdditions: ["disable-model-invocation: true"],
  skipRunnerGen: true,
  // Antigravity's run_command truncates stdout past ~8,000 bytes on older agy
  // CLI builds (head-truncating opening JSON keys and receipts) and middle-
  // truncates past ~9.9 KB on newer Antigravity 2.0 / agy 1.6.1 builds. Keep
  // every directive comfortably under 8,000 bytes.
  directiveMaxBytes: 7500,
  emit,

  // Antigravity loads plugins from directory roots / plugins.json rather than a
  // marketplace.json catalogue file.
  plugin: {
    manifestDir: ".antigravity-plugin",
    kind: "store",
    hostCatalogue: false,
    installRoots: [".agents"],
  },
};

export default manifest;
