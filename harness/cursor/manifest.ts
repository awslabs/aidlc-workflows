// harness/cursor/manifest.ts — the Cursor distribution row.
//
// Projects the harness-neutral core/ tree into dist/cursor/.cursor/. Cursor is
// the most "native" port so far: unlike opencode (engine hidden in .aidlc/) or
// codex (skills composed by emit.ts), Cursor consumes the standard projection
// directly — no emit.ts at all.
//
// Cursor specifics vs Claude (all live-verified against cursor-agent
// 2026.07.23 on Linux; the IDE shares the same .cursor/ discovery):
//   - token → .cursor. Cursor scans ONLY .cursor/rules/, .cursor/agents/,
//     .cursor/skills/, .cursor/commands/, .cursor/hooks.json, .cursor/mcp.json
//     and .cursor/cli.json for native meaning; the engine dirs (tools/,
//     aidlc-common/, knowledge/, sensors/, scopes/, hooks/) are inert data to
//     Cursor and safely share the directory.
//   - the 14 core persona .md files in .cursor/agents/ ARE live native
//     subagents: Cursor's agent frontmatter (name/description/model) is a
//     subset of core's and unknown keys are tolerated (live-verified with the
//     full core frontmatter incl. display_name/examples/disallowedTools).
//     The task tool targets them by name — no emitted twins.
//   - skills: .cursor/skills/<name>/SKILL.md is Cursor's native skill layout,
//     invoked as /<name> with inline argument forwarding (live-verified). The
//     generated stage runners land there via the standard runner-gen step;
//     three authored utility skills add /aidlc-status, /aidlc-jump, and
//     /aidlc-scope without relying on Cursor's legacy commands directory.
//   - rules: Cursor loads ONLY .mdc files with frontmatter from
//     .cursor/rules/ (a plain .md there is ignored, and @-import lines do NOT
//     expand — both live-verified). The method include is therefore split:
//     rules/aidlc.mdc always carries org/team/project, while four agent-decided
//     phase pointers keep phase guidance relevant (live-verified: a phase
//     question loads only the matching phase rule; an off-topic prompt loads
//     none). The sessionStart hook injects the live workflow context.
//   - hooks: .cursor/hooks.json wires camelCase events (matcher-free; the
//     adapter self-filters) to aidlc-cursor-adapter.ts, which normalizes
//     payloads and subprocess-pipes into the byte-shared core hooks.
import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import onboardingFills from "./onboarding.fills.ts";

const manifest: HarnessManifest = {
  name: "cursor",
  productName: "Cursor",
  configNextStep: "open this project in Cursor, then run `/aidlc --doctor`",
  // Cursor sets CURSOR_AGENT in its agent's terminal (Cursor's terminal docs;
  // not yet measured live).
  hostShell: { env: ["CURSOR_AGENT"] },
  // A clean chat for new work started beside other work.
  newChatStep: { text: "open a new chat, then type <entry>" },
  harnessDir: ".cursor",
  orchestratorSkillPath: ".cursor/skills/aidlc/SKILL.md",
  tierFlavor: "cursor",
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
          "sha256:b4bf7694361e76aae9feabc5d985d09afb7863cf8458b0c9aaa73f20a589582f",
          // The variant shipped before the block listed aidlc.settings.local.json.
          "sha256:a87496436cb23f303dee533322bd0896e981e14be1a7abd18e76aa5e113be02c",
          // The variant shipped with a generic template above the AI-DLC lines.
          "sha256:f9fbe33a3e622010a8a45ef199e104077db6ee7ee27137c08c34e81c1a0c24a4",
          // The variant shipped with notes above each group of lines.
          "sha256:8c5a09fbee163fa2a02fbccb1695c2f66a79507a180456240dd380b681b97506",
          // The variant shipped before the block ignored aidlc/active-memory/ (the
          // engine's copy of the active space's method).
          "sha256:cf4554ef90011ebc4bc70c7fbc6ca572c513d5c1e7daa328e406d1069f98e635",
          // The variant shipped before the block ignored aidlc/.aidlc-request-text/
          // (a request the engine has not read yet).
          "sha256:ae1878ec98301ceb4510e711cf79f58dfb44cb486744007acd03ae5e61860665",
          // The variant shipped before the block ignored repos.local.json (one
          // person's own repo paths) or a Bolt worktree's metadata
          // (.aidlc/worktree-meta.json, .aidlc/base-source-listing.tsv).
          "sha256:55d4cfabe04aca4193d53032c003002d3c9c7de4eef90be0afb411d8a6f7e340",
          // The variant 2.11.4 shipped, before the block ignored repos.local.json.
          "sha256:880993e2876c4e1ce73f0354928eb98c7f234a127aeecbd4268aadc508e918ab",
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
          "sha256:78c906200a55665f3a3ce410272c71d4bdcb5764174407da0f69d8ad6d143184",
          "sha256:2907b5293bfd8bd9d5f8b7a8025bfe23edd0ffcd31f925761916088517880936",
          // The 2.9.0 shipped variant (#1131 changed the onboarding record-dir shape).
          "sha256:2ef8a8cd1b72e59d017013b8d261721b1c5dedb82499b44dc9a97be01b6a73cb",
          // The pre-neutral shipped variant (#1268 made the root block harness-neutral).
          "sha256:eeabf9f9555124da3f5ad34eb3a26b9fcbf3e2ccd65610cb9f0182701cf3ef48",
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
    // The copy runtime's installer (copyOnly below): the native projection
    // drops this entry with the file, so a refresh retires the one an earlier
    // native setup wrote.
    {
      path: "install.ts",
      policy: "whole-file",
      legacySignatures: {
        wholeFileHashes: [
          // The pre-neutral shipped variant (#1268 changed this file).
          "sha256:338e1d36257108ce908eb42992e87e5df7cf96003a45e04a72189e4d79110aba",
        ],
      },
    },
  ],

  // Same core projection as claude, into .cursor/.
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
    // The orchestrator skill — Cursor-native layout, /aidlc invocation.
    { src: "skills/aidlc/SKILL.md", dst: "skills/aidlc/SKILL.md" },
    { src: "skills/aidlc/question-rendering.md", dst: "skills/aidlc/question-rendering.md" },
    { src: "skills/aidlc/composer.md", dst: "skills/aidlc/composer.md" },
    { src: "skills/aidlc/tables.md", dst: "skills/aidlc/tables.md" },
    // Cursor-native shortcut skills. Cursor's commands/ surface is legacy;
    // skills are the current slash-invocation primitive.
    { src: "skills/aidlc-status/SKILL.md", dst: "skills/aidlc-status/SKILL.md" },
    { src: "skills/aidlc-jump/SKILL.md", dst: "skills/aidlc-jump/SKILL.md" },
    { src: "skills/aidlc-scope/SKILL.md", dst: "skills/aidlc-scope/SKILL.md" },
    // AIDLC method pointers: standing layers always apply; phase guidance is
    // agent-decided. Cursor has no @-import expansion, so each carries a READ
    // instruction naming aidlc/active-memory/. /aidlc space refreshes that
    // copy (aidlc-includes.ts refreshActiveMemory).
    { src: "rules-aidlc.mdc", dst: "rules/aidlc.mdc" },
    { src: "rules-aidlc-phase-ideation.mdc", dst: "rules/aidlc-phase-ideation.mdc" },
    { src: "rules-aidlc-phase-inception.mdc", dst: "rules/aidlc-phase-inception.mdc" },
    { src: "rules-aidlc-phase-construction.mdc", dst: "rules/aidlc-phase-construction.mdc" },
    { src: "rules-aidlc-phase-operation.mdc", dst: "rules/aidlc-phase-operation.mdc" },
    // The hook shim + wiring (the adapter is authored; the core hook bodies
    // beside it are packaged byte-identical to the Claude harness).
    { src: "hooks/aidlc-cursor-adapter.ts", dst: "hooks/aidlc-cursor-adapter.ts" },
    { src: "hooks.json", dst: "hooks.json" },
    // Project-level permissions: pre-approve AI-DLC's own workflow commands
    // (the dispatcher's engine commands and the aidlc-*.ts tools) so the
    // forwarding loop is not interrupted by a prompt per engine call.
    // .cursor/cli.json is the ONLY project-level CLI config Cursor reads
    // (permissions only, documented contract).
    { src: "cli.json", dst: "cli.json" },
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
    // The copy runtime's non-destructive installer, run from the extracted
    // runtime (`bun "$RUNTIME_ROOT/cursor/install.ts" your-project`). It merges
    // the project-owned Cursor config and onboarding surfaces before copying.
    // Native setup never writes it into a project.
    { src: "install.ts", dst: "install.ts", projectRoot: true, copyOnly: true },
  ],

  // AGENTS.md at the project root — Cursor auto-reads it (root + nested) as
  // plain ambient instructions (no @-import expansion; live-verified).
  onboarding: { dst: "AGENTS.md", projectRoot: true, harnessDst: "rules/aidlc-onboarding.mdc", fills: onboardingFills },

  // .cursor/rules/ is Cursor's native rules dir and our stub deliberately
  // lives there; core projects no rules/ dir, so nothing needs renaming.
  rulesRename: null,

  // Runners generate into .cursor/skills/ and remain explicit-only. Cursor
  // otherwise lets the model auto-activate a relevant skill even when
  // user-invocable is true, which is unsafe for state-mutating stage runners.
  runnerFrontmatterAdditions: ["disable-model-invocation: true"],

  emit: null,

  // The standing rule names the doctor the way each install runs it: a copied
  // install through its own Bun dispatcher, the native release as `aidlc`.
  nativeReplacements: [{
    from: "run `bun .cursor/tools/aidlc.ts doctor` (after installing Bun from https://bun.sh/install if `bun` is not found),",
    to: "run `aidlc doctor`,",
  }],

  plugin: { manifestDir: ".cursor-plugin", kind: "cursor" },
};

export default manifest;
