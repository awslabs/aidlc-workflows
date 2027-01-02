// harness/hermes/manifest.ts — the Hermes Agent distribution row.
// 
// Projects core/ into dist/hermes/.hermes/ and defers native shell surfaces
// to emit.ts if needed. Hermes is a CLI-based agent with native skill system.

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import onboardingFills from "./onboarding.fills.ts";
import emit from "./emit.ts";

const manifest: HarnessManifest = {
  name: "hermes",
  productName: "Hermes Agent",
  configNextStep: "run `hermes`, then `/aidlc --doctor`",
  // Hermes CLI runs commands in the project; its version floor is the
  // first release that supports the hook/skill surfaces this dist uses.
  hookActivation: {
    recovery:
      "Quit Hermes and start it again with just `hermes` in <folder>, then type <entry> to carry on.",
    notRunYet:
      "This is expected before your first Hermes chat in this folder. If you already started one, quit " +
      "Hermes and start it again with just `hermes` in <folder>, then run doctor again.",
    agentStep:
      "Hermes is not running AI-DLC's hooks in this session. Do not retry and do not ask the " +
      "person to answer again. Show the person this line and end your turn: " +
      '"Quit Hermes and start it again with just `hermes` in <folder>, then type <entry> to carry on."',
  },
  // Hermes marks the commands its agent runs with HERMES=1
  hostShell: { env: ["HERMES"] },
  // A clean chat for new work started beside other work
  newChatStep: { text: "start a new session, then type <entry>" },
  harnessDir: ".hermes",
  orchestratorSkillPath: ".hermes/skills/aidlc/SKILL.md",
  tierFlavor: "hermes",
  rootIntegrations: [
    {
      path: ".gitattributes",
      policy: "managed-block",
      marker: "gitattributes",
      shared: "union",
    },
    {
      path: ".gitignore",
      policy: "managed-block",
      marker: "gitignore",
      shared: "union",
      legacySignatures: {
        wholeFileHashes: [],
      },
    },
    {
      path: "AGENTS.md",
      policy: "managed-block",
      marker: "agents",
      shared: "identical",
      legacySignatures: {
        wholeFileHashes: [],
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
    { src: "skills/aidlc-session-cost", dst: "skills/aidlc-session-cost" },
    { src: "skills/aidlc-replay", dst: "skills/aidlc-replay" },
    { src: "skills/aidlc-outcomes-pack", dst: "skills/aidlc-outcomes-pack" },
    { src: "skills/aidlc-issue-report", dst: "skills/aidlc-issue-report" },
    { src: "skills/aidlc-knowledge", dst: "skills/aidlc-knowledge" },
  ],
  harnessFiles: [
    { src: "skills/aidlc/SKILL.md", dst: "skills/aidlc/SKILL.md" },
    { src: "skills/aidlc/question-rendering.md", dst: "skills/aidlc/question-rendering.md" },
    { src: "skills/aidlc/composer.md", dst: "skills/aidlc/composer.md" },
    { src: "skills/aidlc/tables.md", dst: "skills/aidlc/tables.md" },
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
    { src: "hooks/aidlc-hermes-adapter.ts", dst: "hooks/aidlc-hermes-adapter.ts" },
  ],
  onboarding: { dst: "AGENTS.md", projectRoot: true, harnessDst: "onboarding.md", fills: onboardingFills },
  rulesRename: null,
  emit,
  plugin: {
    manifestDir: ".hermes-plugin",
    kind: "store",
  },
};

export default manifest;