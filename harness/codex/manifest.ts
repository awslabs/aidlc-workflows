// harness/codex/manifest.ts — the Codex CLI distribution row.
//
// Projects core/ into dist/codex/.codex/ (rules prose -> aidlc-rules, D-10)
// and defers native shell surfaces to emit.ts (config.toml, hooks.json,
// trust-seed, 14 agent TOMLs, the .agents/skills/ tree). Onboarding uses the
// shared renderer.
//
// Codex specifics vs Claude/Kiro:
//   - token → .codex
//   - rules/ prose -> aidlc-rules/ (Codex's native .codex/rules/ is Starlark
//     permission rules; the AIDLC markdown layers live in
//     aidlc/spaces/<space>/memory/)
//   - skills are NOT shipped in .codex/skills/ — Codex discovers skills at
//     <project>/.agents/skills/, so skipRunnerGen is set and emit() composes
//     the whole skill set (orchestrator + runners + session skills) there.
//   - the only authored .codex/ file is the aidlc-codex-adapter.ts stdin shim
//     (a harnessFile); the agent TOMLs in .codex/agents/ are emitted.

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import emit from "./emit.ts";
import onboardingFills from "./onboarding.fills.ts";

const manifest: HarnessManifest = {
  name: "codex",
  productName: "Codex CLI",
  // AI-DLC's status line items (Codex's own built-ins; task-progress is the
  // update_plan progress the skill keeps current). They ship here, not in
  // .codex/config.toml: Codex has no per-person project file, so the line goes
  // into the shared config only when someone in the project chooses it (#1407).
  statusLine: { items: ["model-with-reasoning", "git-branch", "task-progress", "context-used"] },
  configNextStep: "run `codex` (when it asks about hooks, choose Trust all and continue), then `$aidlc --doctor`",
  // Its matcher-free PreToolUse group beats in the record before each engine
  // command. Codex runs a project's hooks only once the person trusts them in
  // its /hooks screen, which nothing outside Codex can do for them; measured
  // live, the trust counts for the next message in the same chat.
  hookActivation: {
    recovery: "In Codex, type /hooks, press t to trust all, then press Esc. Then carry on in the same chat.",
    // The human-turn hook leaves a heartbeat on every message, before the
    // first workflow too.
    notRunYet:
      "This is expected before your first Codex chat in this folder. If you already started one, type /hooks " +
      "in Codex, press t to trust all, then press Esc, and run doctor again.",
    agentStep:
      "Codex has not been allowed to run this project's AI-DLC steps. Only the person can allow " +
      "it, inside Codex: do not edit any Codex config and do not restart Codex. Their next " +
      "message counts in this same chat. Show the person this line and end your turn: " +
      '"In Codex, type /hooks, press t to trust all, then press Esc. Then carry on here."',
    // Measured live (0.164.0): started in a folder inside the project, Codex
    // offers $aidlc and lists the project's hooks as trusted, but runs them
    // from that folder, where their commands do not find AI-DLC.
    startedInsideProject:
      "AI-DLC's hooks work only when Codex is started in the project folder. Exit Codex, start it again in " +
      "<folder>, then type <entry>.",
  },
  // Codex marks every shell command its model runs: CODEX_SESSION_ID (#2000),
  // and the thread as CODEX_THREAD_ID from 0.145.0.
  hostShell: { env: ["CODEX_SESSION_ID", "CODEX_THREAD_ID"] },
  // A clean chat for new work started beside other work.
  newChatStep: { text: "open a new chat, then type <entry>" },
  // request_user_input takes two or three options besides its own "None of
  // the above" (question-rendering.md, Track 1), so a question is lettered A-C.
  questionOptions: 3,
  harnessDir: ".codex",
  orchestratorSkillPath: ".agents/skills/aidlc/SKILL.md",
  tierFlavor: "codex",
  rootIntegrations: [
    // AI-DLC's part of .gitattributes for GitHub's and GitLab's request diffs;
    // the one source is core/templates/dot-gitattributes.
    {
      path: ".gitattributes",
      policy: "managed-block",
      marker: "gitattributes",
      shared: "union",
      legacySignatures: {
        wholeFileHashes: [
          // The part 2.12.0 shipped, which folded the audit trail, the list of
          // work and the state files too.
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
          "sha256:f919e4bac1790bd1a371d371af473ccbc644f3bb80e4569d190c9364fad771b3",
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:d2569b56aef154c3c04766ed3263947a2d8026c99546a3006775526641951db9",
          // The variant shipped before the block listed aidlc.settings.local.json.
          "sha256:ced6459be00ce352fe298e1ff07759933fa2ebf07a9151ef2f1af995579f7afd",
          // The variant shipped with a generic template above the AI-DLC lines.
          "sha256:007b95fb94d4a2569f4254088f0d70f4f345ff99db34e2784b6d9bc5c169f853",
          // The variant shipped with notes above each group of lines.
          "sha256:25e76c09640300e354ab34e3c67e89d2dfe473940b65bd56c227ca4d5ea92c7b",
          // The variant shipped before the block ignored aidlc/active-memory/ (the
          // engine's copy of the active space's method).
          "sha256:51cb399f2257236cbf63e18cb2e317d75913f1771b5402707a2508cf5f81fa57",
          // The variant shipped before the block ignored aidlc/.aidlc-request-text/
          // (a request the engine has not read yet).
          "sha256:345fbe9fe620718510ecfe9d478233ccf4a5318522884b50fc5540559ace3eed",
          // The variant shipped before the block ignored repos.local.json (one
          // person's own repo paths) or a Bolt worktree's metadata
          // (.aidlc/worktree-meta.json, .aidlc/base-source-listing.tsv).
          "sha256:c2b1232b28a8b5474f7ef8363452f75399366ef227c59d75fa85d7aa2edca7ac",
          // The variant 2.11.4 shipped, before the block ignored repos.local.json.
          "sha256:42e2a975d46b6fd2a582fa539f6df3260a1f2722dd0a113bd312dff7dc2da204",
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
          "sha256:30a9f5f43d87cd29b63e75333b8ef6695f8f4e11909fd6af64e2b6cf0b8cb292",
          "sha256:47678f42e0233de9b0164eb4ec318a3ba3196074d6ec88f69aa7980bc1f2fd0d",
          "sha256:821b2149c7c6c2b6592eecd10623823fc5579fc4ae52f2ad272e00c93013d027",
          "sha256:83c6e5141646dc604c87d80622fc898761a69bd0c9caebb398441bce9f1d0727",
          "sha256:b3a07e9bb603fb0a2328004fc7cf2294afc670ec6f350a43de9c15d6e27aa04e",
          "sha256:bfc2adb83e00041750b1d19c9f3167cb7f5f5502a62af83a58d0a2828890febf",
          "sha256:d8afae6a0813f5298cf873a047664cf485308c6e0dad41dde53d8dcb27dd7769",
          "sha256:f1deb7dc72a78fe7d39c71ad2fe6c0f41248c03cde7fb36b7a478f5b9233881c",
          "sha256:f7c55e9917d3801f676fba066fdd78d8df2c36311e8d6e78068965fc7b4371fa",
          "sha256:457ff3626bf6ff4a0f6f1f7a44a1d2cbcd91490600e2332742dcf655da25b7f3",
          "sha256:9be9c5cc4a25e5b4c71b3ae35188e1a543504f19cbd5d0a20892777b0904800e",
          "sha256:bc41aca84970977673af3c0b8212a1f7a4d995a4b47fc7894b1c5b342e4a3601",
          "sha256:b3d4d0d178a01591629dbf79083b00e7a3ad42f59f79cbfc88d05b7615704a70",
          // The pre-v2-sync shipped variant.
          "sha256:d9be36630b49183203ae4d97946c243e3b8840202ee6f080c738e0f01343e33a",
          // Keep provider-era and pre-engine-directory root files recognizable.
          "sha256:cc3212fc7335018158882cbaa141ac6fd02cee53bbceb00bd185f416fa06ff8f",
          "sha256:412776ee4595c453511a911e06c7729285bb5338b30584f8570908b273e27296",
          "sha256:dd650e54fb2e645b6f30002f91f8f6f174fe34550295582f5b6a95356edaed77",
          // The 2.9.0 shipped variant (#1131 changed the onboarding record-dir shape).
          "sha256:87563548299dd2a0c1fcd3cde480b612bd1ec767a2550dbc05a6a041a3d7f522",
          // The pre-neutral shipped variant (#1268 made the root block harness-neutral).
          "sha256:c7843449d549d4226be39169a9c31bf89694cd0b0754cb1ee68bdf61759538ce",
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

  // Core projection: NO session skills (emitted to .agents/skills/ by emit).
  // Persona .md files ARE core (the conductor reads them as prose; Codex agent
  // discovery reads only the emitted .toml).
  coreDirs: [
    { src: "tools", dst: "tools" },
    { src: "aidlc-common", dst: "aidlc-common" },
    { src: "knowledge", dst: "knowledge" },
    { src: "rules", dst: "aidlc-rules" },
    { src: "sensors", dst: "sensors" },
    { src: "scopes", dst: "scopes" },
    { src: "agents", dst: "agents" },
    { src: "hooks", dst: "hooks" },
  ],

  // The one authored .codex/ surface: the stdin adapter shim. The orchestrator
  // skill is authored too but is EMITTED into .agents/skills/aidlc/ by emit().
  harnessFiles: [
    { src: "hooks/aidlc-codex-adapter.ts", dst: "hooks/aidlc-codex-adapter.ts" },
    // Project-root .gitignore (beside .codex/, not inside it) for the aidlc/
    // workspace layout: cursors + machine-local runtime ignored, the shared work
    // (memory/codekb/registry/state/audit shards/artifacts) committed. Authored as
    // dot-gitignore so it does not act as a live ignore inside harness/codex/.
    // projectRoot routes it to dist/codex/.gitignore + the --check determinism
    // guard.
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
  ],

  onboarding: { dst: "AGENTS.md", projectRoot: true, harnessDst: "onboarding.md", fills: onboardingFills },

  rulesRename: "aidlc-rules",

  // Skills go to .agents/skills/ via emit, not <harnessDir>/skills/ via runner-gen.
  skipRunnerGen: true,

  // `codex plugin marketplace add <folder>` reads only
  // .agents/plugins/marketplace.json; a catalogue in .codex-plugin/ is refused
  // as "does not contain a supported manifest" (codex-cli 0.160).
  plugin: { manifestDir: ".codex-plugin", marketplaceDir: ".agents/plugins", kind: "store" },

  emit,
};

export default manifest;
