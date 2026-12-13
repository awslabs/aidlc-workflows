// harness/opencode/manifest.ts — the opencode distribution row.
//
// Projects the harness-neutral core/ tree into dist/opencode/.aidlc/ and defers
// every opencode-native surface to emit.ts (the .opencode/ shell: subagent .md
// files, the /aidlc command, the hook-adapter plugin). Verified live against
// opencode 1.17.18.
//
// opencode specifics vs Claude:
//   - token → .aidlc, NOT .opencode. opencode auto-imports every *.ts under
//     .opencode/tools/ and .opencode/tool/ as custom tool definitions
//     (live-verified: a CLI-style script there crashes the session), so the
//     engine tree cannot live inside .opencode/. It ships at .aidlc/ — a dir
//     opencode never scans — and the shipped opencode.json registers
//     `skills.paths: [".aidlc/skills"]` so skills are discovered there
//     (live-verified).
//   - .opencode/ carries ONLY natively-consumed emissions (emit.ts): the 14
//     persona subagents (.opencode/agents/*.md, mode: subagent + projected
//     tier keys), the /aidlc command (.opencode/command/aidlc.md), and the
//     hook-adapter plugin (.opencode/plugin/aidlc-opencode-adapter.ts, the
//     auto-discovered plugin seam mapping opencode hook moments onto the core
//     hook bodies in .aidlc/hooks/).
//   - the method tree reaches ambient context via the `instructions` glob in
//     the shipped opencode.json ("aidlc/active-memory/**/*.md",
//     live-verified): opencode's native include surface, reading the engine's
//     git-ignored copy of the active space's memory (aidlc-includes.ts).
//   - opencode auto-reads the project-root AGENTS.md (its primary rules file).

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import onboardingFills from "./onboarding.fills.ts";
import emit from "./emit.ts";

const manifest: HarnessManifest = {
  name: "opencode",
  productName: "opencode",
  configNextStep: "run `opencode`, then `/aidlc --doctor`",
  // Its tool.execute.before hooks for bash beat in the record before each
  // engine command, review-freeze and plan-approval-guard before their own off
  // switches. Measured live: the plugin does not load under `--pure` or from a
  // start in a subfolder, and a plain `opencode` in the project folder loads it.
  hookActivation: {
    recovery:
      "Quit opencode and start it again with just `opencode` in <folder>, then type <entry> to carry on.",
    // The plugin's human-turn hook leaves a heartbeat on every message, before
    // the first workflow too.
    notRunYet:
      "This is expected before your first opencode chat in this folder. If you already started one, quit " +
      "opencode and start it again with just `opencode` in <folder>, then run doctor again.",
    agentStep:
      "AI-DLC's opencode plugin is not loaded in this session. Do not retry and do not ask the " +
      "person to answer again. Show the person this line and end your turn: " +
      '"Quit opencode and start it again with just `opencode` in <folder>, then type <entry> to carry on."',
  },
  // opencode marks the commands its agent runs with OPENCODE=1, the mark
  // hostRunsThisChat (aidlc-rules-held.ts) reads for an opencode chat.
  hostShell: { env: ["OPENCODE"] },
  // A clean chat for new work started beside other work.
  newChatStep: { text: "start a new session, then type <entry>" },
  harnessDir: ".aidlc",
  orchestratorSkillPath: ".aidlc/skills/aidlc/SKILL.md",
  tierFlavor: "opencode",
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
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:d791057d6b667517197a450bc6ba633c36e148d62e09c90a8992d787c914a44f",
          "sha256:d86a61b7376772dcc7afdaefd63ce185f99d9c32d0e455668cf3b52f91a13d40",
          // The 2.9.0 shipped variant (#1131 changed the onboarding record-dir shape).
          "sha256:db6e65ed85d6b47ca47d72b5a323ddc4dca76d021cce92591c1a28b26d9f237a",
          // The pre-neutral shipped variant (#1268 made the root block harness-neutral).
          "sha256:c5b990429fe6dfa084d58fc592d1d22c1170cc35aa98f9cbb2c82b9924520eda",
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
    {
      // The team's own opencode.json (model, provider, instructions,
      // permission rules) keeps everything it has: AI-DLC adds only its own
      // entries, its asks for the team's own commands first so the team's
      // rules after them decide. Its part ships in root-blocks; a copy leaves
      // the file out and its setup adds the part. A file AI-DLC wrote whole
      // before is adopted by the signatures below.
      path: "opencode.json",
      policy: "json-entries",
      legacySignatures: {
        wholeFileHashes: [
          // The pre-neutral shipped variant (#1268 changed this file).
          "sha256:3be60b2be72b7a423fdaa90fd7d0d9d19613875c05ad5f1a2b6e20fcb54cd1e5",
          "sha256:bc216975f2d614214fc6b6cc612c78f7da3f2b3f56492f0c252297fdc51fb928",
          // The file 2.10.0 wrote whole, Bun-shaped copy and native release.
          "sha256:d8118ed1ea8d76b2b89c55fdf87bc0405325c03c2f72fee5dd689c59fc745a78",
          "sha256:34904172eae6868a8bcf99cddab1b17639d98d022cb32339a5a05c5b2d096ba1",
        ],
      },
    },
  ],

  // Same core projection as claude, into .aidlc/. The persona .md files ARE
  // core (the conductor adopts them inline from .aidlc/agents/); the
  // opencode-native subagent copies in .opencode/agents/ are emitted.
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
    // The orchestrator skill, inside .aidlc/skills/ (discovered via the
    // opencode.json skills.paths glob, like every generated runner).
    { src: "skills/aidlc/SKILL.md", dst: "skills/aidlc/SKILL.md" },
    { src: "skills/aidlc/question-rendering.md", dst: "skills/aidlc/question-rendering.md" },
    { src: "skills/aidlc/composer.md", dst: "skills/aidlc/composer.md" },
    { src: "skills/aidlc/tables.md", dst: "skills/aidlc/tables.md" },
    // Project config at the dist ROOT (opencode reads ./opencode.json):
    // skills.paths (skill discovery), instructions glob (the method include),
    // and the native aidlc command permissions.
    { src: "opencode.json", dst: "opencode.json", projectRoot: true },
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
  ],

  // Neutral root guidance is shared; opencode.json loads the native setup separately.
  onboarding: { dst: "AGENTS.md", projectRoot: true, harnessDst: "onboarding.md", fills: onboardingFills },

  // .aidlc/ is AIDLC's own dir; core's rules/ name has nothing to collide with.
  rulesRename: null,

  emit,

  // Host plugin projection: opencode's own plugin store is JS-module-shaped
  // (not folder-drop stage bundles), so the projection ships the uniform
  // store layout for manual composition. The compose hooks.json wiring is not
  // executable by opencode today — documented limitation.
  plugin: {
    manifestDir: ".opencode-plugin",
    kind: "store",
    installRoots: [".opencode"],
    // opencode installs a plugin from an npm module and reads no catalogue file.
    hostCatalogue: false,
  },
};

export default manifest;
