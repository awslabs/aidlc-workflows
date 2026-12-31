// harness/claude/manifest.ts — the Claude Code distribution row.
//
// One core, N harnesses (dist-unified). This manifest tells scripts/package.ts
// how to project the harness-neutral core/ tree into dist/claude/.claude/:
//   - the harness directory token substitution ({{HARNESS_DIR}} → .claude)
//   - the per-dir map (core/<src> → <harnessDir>/<dst>); Claude renames nothing
//   - which authored files live in harness/claude/ and where they land
//
// Claude is a peer harness, not the identity transform: its prose carries the
// same {{HARNESS_DIR}} token as every other harness; the packager substitutes
// `.claude` here.

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import onboardingFills from "./onboarding.fills.ts";

const manifest: HarnessManifest = {
  name: "claude",
  productName: "Claude Code",
  // AI-DLC's status line. It ships here, not in .claude/settings.json: the
  // team file outranks the person's own status line, so the engine writes this
  // into their .claude/settings.local.json only when they choose it (#1407).
  statusLine: {
    type: "command",
    command: 'bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine statusline',
  },
  // SubagentStop runs before a foreground agent's result comes back (it can
  // keep the agent running), and a background dispatch is counted in the
  // in-flight ledger until its SubagentStop. Claude Code sets
  // CLAUDE_CODE_SESSION_ID in its agent's shell.
  agentFinishRecorded: { env: ["CLAUDE_CODE_SESSION_ID"] },
  // AskUserQuestion takes four options besides its own "Type something" row
  // (question-rendering.md, "Batching limits"), so a question is lettered A-D.
  questionOptions: 4,
  // A Claude Code session open before setup has no /aidlc and runs none of
  // its hooks until it starts again.
  configNextStep:
    "open Claude Code in this project (if it is already open in this folder, exit it and start it again) " +
    "and run `/aidlc --doctor`",
  // Its Bash PreToolUse hooks beat in the record before each engine command,
  // and reviewer-scope beats before its own off switch. Measured live: a
  // project's .claude/settings.local.json outranks the project and user files,
  // so one `"disableAllHooks": false` there covers a switch-off in any of them
  // without touching the person's user settings, and it takes effect in the
  // same chat (no restart; /hooks is not the step).
  hookActivation: {
    recovery:
      'Set "disableAllHooks": false in this project\'s .claude/settings.local.json; it works in ' +
      "the same chat. If you started Claude Code with a setting that turns hooks off, start it " +
      "again without that setting. If your organization's Claude Code settings block this " +
      "project, ask your Claude Code administrator to allow project hooks. If AI-DLC was set up " +
      "while Claude Code was open, exit Claude Code and start it again in this folder, then type " +
      "<entry>.",
    agentStepEdits: ".claude/settings.local.json",
    // Measured live: Claude Code runs none of the hooks in a settings.json it
    // cannot parse as strict JSON, and config stops on such a file, so that
    // case names the file. A file that registers none of AI-DLC's hooks gets
    // them back from config, which keeps the person's own. The restart matches
    // what config itself says.
    registration: {
      file: ".claude/settings.json",
      missing:
        ".claude/settings.json is missing from this project, so Claude Code runs none of AI-DLC's hooks here. " +
        "In a terminal in this folder, <repair>, then exit Claude Code and start it again in this folder, " +
        "and type <entry>.",
      invalid:
        "Claude Code cannot read this project's .claude/settings.json because it is not valid JSON, so it runs " +
        "none of AI-DLC's hooks here. Correct the file, then exit Claude Code and start it again in this folder, " +
        "and type <entry>.",
      unwired:
        ".claude/settings.json in this project does not register AI-DLC's hooks, so Claude Code runs none of them " +
        "here. In a terminal in this folder, <repair>, then exit Claude Code and start it again in this folder, " +
        "and type <entry>.",
    },
    // The human-turn hook leaves a heartbeat on every message, before the
    // first workflow too.
    notRunYet:
      "This is expected before your first Claude Code chat in this folder. If you already started one, set " +
      '"disableAllHooks": false in this project\'s .claude/settings.local.json (it works in the same chat). If ' +
      "you started Claude Code with a setting that turns hooks off, start it again without that setting; if " +
      "AI-DLC was set up while Claude Code was open, exit Claude Code and start it again in this folder. Then " +
      "run doctor again.",
    agentStep:
      "Claude Code is not running AI-DLC's hooks in this project. First show the person this " +
      'line: "Choose Yes when Claude Code asks to change this project\'s settings, then answer ' +
      'the question below." Then set `"disableAllHooks": false` in this project\'s ' +
      "`.claude/settings.local.json`, keep every other key as it is, and create the file if it " +
      "does not exist; Claude Code asks the person before it changes its settings. It works in " +
      "this chat: do not ask for a restart and do not mention /hooks. Then run <next> and act " +
      "on what it returns, so the waiting question shows again. If it brings back this same " +
      "message, the hooks are still off from outside this project: show this line instead and " +
      'end your turn: "Claude Code is still starting with its hooks off. If AI-DLC was set up while ' +
      "Claude Code was open, exit Claude Code and start it again in this folder, then type <entry>. " +
      "If you started it with a setting that turns hooks off, start it again without that setting; " +
      'otherwise ask your Claude Code administrator to allow project hooks."',
    // Measured live (2.1.278, 2.1.310): started in a folder inside the
    // project, Claude Code offers /aidlc there but runs none of the project's
    // hooks, whatever the settings say.
    startedInsideProject:
      "Claude Code runs this project's hooks only when it is started in the project folder. Exit Claude Code, " +
      "start it again in <folder>, then type <entry>.",
  },
  // Claude Code marks every command its agent runs (measured in its Bash tool,
  // 2.1.318); a native engine with several tools set up reads this to know it
  // runs for Claude Code.
  hostShell: { env: ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID"] },
  // A clean chat for new work started beside other work: /clear starts a new
  // conversation and keeps the old one for /resume.
  newChatStep: { text: "type /clear, then <entry>" },
  harnessDir: ".claude",
  orchestratorSkillPath: ".claude/skills/aidlc/SKILL.md",
  tierFlavor: "claude",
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
          "sha256:3da36b2d01551aeae2e366caa08be8cce0dbc9110e252445dcaa4e758e24a0b6",
          "sha256:4f1cd2e930bd37d2f5d715a06ea3fa1e2d39479fc662f0f0562116376132114b",
          "sha256:f2affb8b34499f057284852456cb8a24ae586b8e816595bf98346141f3516281",
          // The pre-v2-sync shipped variant.
          "sha256:d397e69ac701a663158ccb43fda3f0a23c86365f29419a8c9a5e3287a490370d",
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:87e4c1237816c477096f2291f1204885692bf39e487afb3d9f67cf7e9b2c84fb",
          // The variant shipped before the block listed aidlc.settings.local.json.
          "sha256:1d51ae4ca4f74f842336dce75bc66bb4bbf55ce2de7c802ab059504cca99fd7b",
          // The variant shipped with a generic template above the AI-DLC lines.
          "sha256:631688bc85683ea22c9415cb345c69169cff4ac45ec006c258217cd261a7793f",
          // The variant shipped with notes above each group of lines.
          "sha256:051866aa49f8ed915ab5ae30707422068df814ca5be806a1fe28784c543a4aab",
          // The variant shipped before the block ignored aidlc/active-memory/ (the
          // engine's copy of the active space's method).
          "sha256:a618a3a615ef7159c7eed634a5a332bf9d017f8e28d6b0f0adad9db1d2d725e0",
          // The variant shipped before the block ignored aidlc/.aidlc-request-text/
          // (a request the engine has not read yet).
          "sha256:3cc1cbd212d2ca0dbf1e525eb9a40d4694a585eb7864d8b877f8fe8bd99122dc",
          // The variant shipped before the block ignored repos.local.json (one
          // person's own repo paths) or a Bolt worktree's metadata
          // (.aidlc/worktree-meta.json, .aidlc/base-source-listing.tsv).
          "sha256:839f98012dd457ed13dcf19547b992130a2c44ef7afa73fb3faf000137a087d7",
          // The variant 2.11.4 shipped, before the block ignored repos.local.json.
          "sha256:c4dbcd2ecd6243a4759c148f38bd764042f2563f6a679f732c25471cd308ec77",
        ],
      },
    },
    {
      path: ".mcp.json",
      policy: "json-map",
      jsonKey: "mcpServers",
      optional: true,
      legacySignatures: {
        jsonEntryHashes: {
          context7: [
            "sha256:8a440d21705f35c8f5649f118d17f786e08d589fb2dd888f5de5aa503233afbf",
          ],
          "aws-mcp": [
            "sha256:d6ff496cb02a8b61d81f8534b179f60e42173ee8510eebe3428bf0bfe30ff0aa",
          ],
          "aws-pricing": [
            "sha256:43bc3467687da178f795ad41ad8767da8b255780f95b64d5c7464b2fbff9ef40",
          ],
          "aws-iac": [
            "sha256:9fea0efb8aea62ec3446cc8201bc74cae477c75d36659b47e93d53981cb94686",
          ],
          "aws-serverless": [
            "sha256:858610c8f5ccbbecc39595fdf866f68d0fb32d62750b3d50ee4bdef7ec1d104b",
          ],
        },
      },
    },
  ],

  // core/<src> → <harnessDir>/<dst>. Claude keeps every core dir name as-is.
  // The method ("memory") is not a core dir projected into the harness tree; it
  // lives at the workspace-root aidlc/spaces/default/memory/ (one hand-editable
  // copy, emitted by the packager's memory step), read by Claude through
  // aidlc/active-memory/ via the .claude/rules/aidlc.md @-stub (a harnessFile).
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

  // Authored harness surfaces copied verbatim (with token substitution on .md)
  // from harness/claude/<src> → <harnessDir>/<dst>.
  harnessFiles: [
    { src: "skills/aidlc/SKILL.md", dst: "skills/aidlc/SKILL.md" },
    { src: "skills/aidlc/question-rendering.md", dst: "skills/aidlc/question-rendering.md" },
    { src: "skills/aidlc/composer.md", dst: "skills/aidlc/composer.md" },
    { src: "skills/aidlc/tables.md", dst: "skills/aidlc/tables.md" },
    // The AIDLC method @-import stub: .claude/rules/aidlc.md pulls the method
    // into Claude's ambient context by reference (explicit @-imports of the
    // engine's git-ignored copy of the active space's memory,
    // aidlc/active-memory/*). The rules/ dir is not a core projection; this stub
    // is the only file in it.
    { src: "rules-aidlc.md", dst: "rules/aidlc.md" },
    { src: "settings.json", dst: "settings.json" },
    { src: "settings.local.json.example", dst: "settings.local.json.example" },
    // Project-root install files (beside .claude/, not inside it). The
    // copy-channel projection includes them at its root. Authored here
    // (not core/) because they are Claude-Code-specific: .mcp.json is the
    // Claude MCP-server registry (Kiro/Codex configure MCP differently and ship
    // none), and the .gitignore names `.claude/settings.local.json`. projectRoot
    // routes them to dist/claude/<dst> and brings them under the whole-tree
    // determinism comparison. dot-gitignore is the authored name so it does not
    // act as a live ignore inside harness/claude/.
    { src: ".mcp.json", dst: ".mcp.json", projectRoot: true },
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
  ],

  // Claude keeps neutral guidance and native setup together in its always-on file.
  onboarding: { dst: "CLAUDE.md", fills: onboardingFills },

  rulesRename: null,

  runnerFrontmatterAdditions: ["disable-model-invocation: true"],

  // No emit() plugin: Claude's runners come from the shared runner-gen
  // composition and its compiled data from graph compile, both driven by the
  // packager.
  emit: null,
};

export default manifest;
