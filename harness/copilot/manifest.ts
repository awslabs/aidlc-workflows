// harness/copilot/manifest.ts — the GitHub Copilot distribution row.
//
// ONE dist serves BOTH Copilot surfaces — Copilot CLI (1.0.74+) and VS Code
// agent mode (1.130+) — because GitHub converged them on the same project
// discovery paths: .github/skills/, .github/agents/, .github/hooks/, and the
// root AGENTS.md are read identically by both (compat spike, 10 live CLI
// probes + IDE parser extraction in the compatibility-spike evidence). Splitting
// cli/ide harnesses would ship two dists competing for the
// same .github file paths; the divergences are authoring rules instead:
//   - hooks registered under PascalCase event names → BOTH surfaces deliver
//     Claude-shaped snake_case payloads (one adapter path);
//   - agent `tools:` uses the UNION vocabulary (each surface silently ignores
//     the other's names — live-verified, no fallback-to-all);
//   - agents carry NO `model:` field (the CLI forwards IDE display names
//     verbatim to the BYOK provider → live-verified 400; tierFlavor copilot
//     is model-omitted by type).
//
// Copilot specifics vs Claude:
//   - token → .aidlc, NOT .copilot or .github. Project-level .copilot/ is not
//     a documented discovery root (only ~/.copilot has COPILOT_HOME
//     semantics), and .github/ is SHARED with real repo content (workflows,
//     templates) — the engine tree cannot own it. The engine ships at
//     .aidlc/ — a dir neither Copilot surface scans (the opencode precedent)
//     — and emit.ts writes only aidlc-named files into .github/.
//   - .github/ carries ONLY natively-consumed emissions (emit.ts): the hook
//     wiring (.github/hooks/aidlc.json → the adapter in .aidlc/hooks/), the
//     14 persona agents (.github/agents/aidlc-*-agent.md), and the full
//     skills tree (.github/skills/: orchestrator + generated runners +
//     session skills — Copilot discovers project skills there, so the
//     standard <harnessDir>/skills/ runner-gen step is skipped).
//   - Copilot auto-reads the project-root AGENTS.md (both surfaces).
//   - An .aidlc runtime dir is ALSO what the opencode harness ships; an
//     install is disambiguated by its wiring files (.github/hooks/aidlc.json
//     + .aidlc/hooks/aidlc-copilot-adapter.ts here vs .opencode/plugin/
//     there) — the doctor probes exactly that.

import type { HarnessManifest } from "../../scripts/manifest-types.ts";
import onboardingFills from "./onboarding.fills.ts";
import emit from "./emit.ts";

const manifest: HarnessManifest = {
  name: "copilot",
  productName: "GitHub Copilot",
  configNextStep: "start Copilot CLI or VS Code agent mode, then run `/aidlc --doctor`",
  // VS Code runs repo hooks only in a trusted workspace with Chat: Use Hooks
  // on, which an organization policy can switch off, and skips them without a
  // word in the chat; the CLI runs them only in a folder it trusts. The adapter
  // leaves a heartbeat at a chat's SessionStart before the first workflow, and
  // the PreToolUse guards leave one in the record before each engine command
  // the agent runs, so a working install never sees notRunYet after a chat or
  // the agent step at all. Measured live: the agent's own edit of the folder
  // setting works for the person's next message in the same chat, with no
  // reload; an untrusted folder needs no line, since VS Code asks on the first
  // message. The agent step reads any "fix it" as this setting, because a
  // person asked "can you fix it?" near the old notice and the agent changed
  // their project instead.
  hookActivation: {
    recovery:
      'In VS Code, turn on Chat: Use Hooks for this folder ("chat.useHooks": true in ' +
      ".vscode/settings.json), then send your next message in the same chat. If your " +
      "organization has switched it off, ask your administrator to turn it on. In the Copilot " +
      "CLI, start it again in this folder and trust the folder when it asks.",
    notRunYet:
      "This is expected before your first Copilot chat in this folder. If you already started " +
      'one, turn on Chat: Use Hooks in VS Code for this folder ("chat.useHooks": true in ' +
      ".vscode/settings.json; if your organization has switched it off, ask your administrator " +
      "to turn it on), or in the Copilot CLI trust this folder when it asks, then send a " +
      "message and run doctor again.",
    notRunInWorkflow:
      "Turn on Chat: Use Hooks in VS Code for this folder (in the Copilot CLI, trust this folder " +
      "when it asks), then carry on.",
    agentStepEdits: ".vscode/settings.json",
    agentStep:
      "Copilot is not running AI-DLC's hooks in this folder. In VS Code: open " +
      "`.vscode/settings.json` by its path (VS Code's file search skips it, so do not search), " +
      'set `"chat.useHooks": true`, keep every other key as it is, and create the file if it ' +
      'does not exist. Then show the person this line: "Fixed. Send your next message here to ' +
      'carry on." If a question was waiting for their answer, show this line instead, then that ' +
      'question: "Fixed. Answer the question below to carry on." If the file already said ' +
      '`true`, show this line instead: "Your organization has switched off Chat: Use Hooks in ' +
      'VS Code. Ask your administrator to turn it on." In the Copilot CLI, change no file and ' +
      'show this line instead: "Quit Copilot, start it again in this folder and trust the folder ' +
      'when it asks, then type <entry> to carry on." In a headless `copilot -p` run, show this ' +
      'line instead: "Start copilot in this folder once, trust the folder when it asks and ' +
      'choose to remember it, then run copilot -p again." Until the person has done their step, ' +
      'do not touch the project\'s files or the workflow, and read any "fix it" as this setting. ' +
      "End your turn right after " +
      "the line: your own next command in this turn would still run without the change.",
    // Nothing Copilot documents tells a `copilot -p` run from an interactive
    // one, so the Copilot CLI's line is true in both.
    agentStepInHost: {
      env: ["COPILOT_CLI"],
      text:
        "Copilot is not running AI-DLC's hooks in this folder. Show the person this line: \"Quit Copilot if it " +
        "is open, start copilot in this folder and trust the folder when it asks (choose to remember it if you " +
        "use copilot -p here). Then type <entry> to carry on, or run your copilot -p command again.\" Until the " +
        "person has done their step, do not touch the project's files or the workflow. End your turn right " +
        "after the line.",
    },
  },
  // Copilot CLI marks every process it starts with COPILOT_CLI=1 (#2921). VS
  // Code agent mode marks none, so beside another tool it is not told apart.
  hostShell: { env: ["COPILOT_CLI"] },
  // A clean chat for new work started beside other work.
  newChatStep: { text: "open a new chat, then type <entry>" },
  harnessDir: ".aidlc",
  orchestratorSkillPath: ".github/skills/aidlc/SKILL.md",
  tierFlavor: "copilot",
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
          "sha256:f52e6097d36c2e5bc199a2529469a4c6e7c507f7960f94a0b2b46f9aeee60e56",
          // The variant shipped before the block listed aidlc.settings.local.json.
          "sha256:1a25bf94915b9f1c67136cfb36f5c82c03c6f6540deddd2af9e760e0f93069df",
          // The variant shipped with a generic template above the AI-DLC lines.
          "sha256:a739ce7cf309c603b4c962313a53cb2a238888b73c204a86f928cd61dcb3e548",
          // The variant shipped with notes above each group of lines.
          "sha256:d23129d2d4de49fdd943b9966c2995cc5064b365a2741c8b4a8f50c0facf2c1a",
          // The variant shipped before the block ignored aidlc/active-memory/ (the
          // engine's copy of the active space's method).
          "sha256:a2fb9d52cb1ad3a360d7abdaddabb6920965b6b1a7acceb14881ad93b4975bbe",
          // The variant shipped before the block ignored aidlc/.aidlc-request-text/
          // (a request the engine has not read yet).
          "sha256:2091d36da7f7306179da27227857564334f3a455327f365984db6c94a4cc6412",
          // The variant shipped before the block ignored repos.local.json (one
          // person's own repo paths) or a Bolt worktree's metadata
          // (.aidlc/worktree-meta.json, .aidlc/base-source-listing.tsv).
          "sha256:0ece34fe64acc940324082a0ed97621ff2472ddc0e611e745a6d7388e532fcea",
          // The variant 2.11.4 shipped, before the block ignored repos.local.json.
          "sha256:6c5a7b3d0059a0fe5067de62e20fb2733215ee43391cdadec3206b6fd05fe6d6",
        ],
      },
    },
    {
      // VS Code pauses agent mode after `chat.agent.maxRequests` requests in
      // one turn (default 50) to ask "Continue to iterate?", and the chat sits
      // silent until someone answers; one Construction stage passes that
      // (#1411). VS Code runs repo hooks only with `chat.useHooks` on, and a
      // folder's value beats a user setting that is off (measured live). Config
      // adds each when the project does not set it, and never changes a value
      // the team set, other keys, or comments. Optional: the
      // copy runtime leaves the file out (copyChannelOmits), since copying it
      // would replace the team's own.
      path: ".vscode/settings.json",
      policy: "jsonc-settings",
      optional: true,
    },
    {
      path: "AGENTS.md",
      policy: "managed-block",
      marker: "agents",
      legacySignatures: {
        wholeFileHashes: [
          // Keep pre-engine-directory unmarked root files recognizable.
          "sha256:9550b31b8f3f32992c1ae1035bfa57a782f04821530214a2f2e1fd1690e209ab",
          "sha256:1b8b3b4b10de3307a927429a676f5dd7440099a6d18859f603328b5ed239e6c7",
          // The 2.9.0 shipped variant (#1131 changed the onboarding record-dir shape).
          "sha256:bf3077a6520e2735f618bad386858afc57edceaa791d98de7a6c269d71861e56",
          // The pre-neutral shipped variant (#1268 made the root block harness-neutral).
          "sha256:55b31ba55f6e7ebc47fe76a00039e2ec16e020503fb63791cbd8665438ff32ac",
          // The pre-Guards shipped variant (the onboarding gained its Guards section).
          "sha256:7a3a19981ba7a3c447b54eb0d0b1e96f8c9931687595967103cb5dfbb3c2b309",
          // The pre-skill-prefix shipped variant (#1341: user-typed skill
          // names rendered the shell invocation instead of the skill command).
          "sha256:622ebad60ee4fed6a2a9811e7378ccbff6b76d651aaee00fd079b02471d8cf06",
          // The pre-plan-offer shipped variant (its onboarding said the init
          // runner always creates the first record in one step).
          "sha256:a25a15052889fe6b5900f0fef5262cc50cb00bb436e52f1eb1abe62db35b2f50",
          // The variant whose folder-trust bullet said both Copilot surfaces
          // read trustedFolders (VS Code never does).
          "sha256:2f43e54233a3feefa17e8dd3c6fd65f0ef50268d7fe46b3adb93c1d6bcf15a89",
          // The variant shipped before runners became typed-only (it had no
          // line on reading a runner typed in a headless run).
          "sha256:1095316799b8630bcb498539cb82b9b0907fa7aa69cdfb3ee6a9b489c8ed42e3",
          // The variant shipped before the onboarding named the command for a
          // model or effort request.
          "sha256:d35dbc2ff6a2cad09144e8a625144bfbce4c0e91212a2da39d45da11198474f4",
          // The pre-person-drives shipped variant (its Guards section named a
          // command for the person to type; now the agent runs the setter).
          "sha256:33c0f4b7fc213c3bddcc81d33de244e07a05659d1fc8ac474da63f4b4d19b2d6",
          // The variant whose Guards section had no checks table and no
          // per-project route for a check the person asks to switch.
          "sha256:1aa11fdd7d49c9d390e9ef99004b76eef31541da5f20d52e311f633120f3579b",
          // The variant whose Guards section did not say that the guards as a
          // whole are the Guard Policy.
          "sha256:038b76450d7264af3092a0121bb60567f31391180f244532a399867ed94ca994",
          // The variant shipped before the onboarding waited for the person to invoke AI-DLC.
          "sha256:00efc5b85d53364a162f5f0eb604842f96fa94fdcb1e23ee6c286b707b93f336",
          // The variant whose Guards section did not say that "re-approve when
          // files change" is Guard Policy relaxed.
          "sha256:7d1b6554a2de2b97b8e14f96ec99d218722d18c100de166cb1a5831bb2c11bfc",
          // The variant whose title asked to be replaced with the project's name (#2058).
          "sha256:cdfb9d50a7899b4c5a2aa3128d49a2f50c12ee9d3aba13dbe42ff92ad7a2f22e",
          // The variant shipped before the checks paragraph offered the wider place as a
          // plain question, so an install that still carries it stays recognizable.
          "sha256:3979d69468a5997423ef8fe3b7d9f9bc948ddf34524ca39e1c10112a6a80f835",
          // The variant shipped before the method include read aidlc/active-memory/
          // (the engine's copy of the active space's method).
          "sha256:2a818c7c6a39421df576d70829d4d2c960809df3d60b32ca1a0659965c56433a",
          // The variant whose onboarding said the init runner with a scope
          // always creates the work in one step (a scope alone now asks first).
          "sha256:0274b7bd2c26f8fc6158aafd6632a99aced247305d2aa09d1c60312283de7e69",
          // The variant whose onboarding said headless `copilot -p` runs also
          // need GITHUB_COPILOT_PROMPT_MODE_REPO_HOOKS=1 (a trusted folder is enough).
          "sha256:6130b11ceb91e334f30940d3a3a1f40b41e82519ac777b0177c089b35f348442",
          // The variant whose setter rows named no --person-words.
          "sha256:ad6ccb9e0d8fbfc3224448ed45c6d3b278ffb8afdffe697ef2f362cfafeb44bf",
          // The variant whose Guards paragraph did not say a remark about a check is not a request to change it.
          "sha256:fde31c458f35dc77c83845acdad3d4715a4c87a219f2004fc6c96625c7933d29",
          // The variant whose Guards paragraph had the agent work out and ask the wider-place
          // question itself (the switch's own line now carries it).
          "sha256:724c2e36547e1eab35a3637595cea3f4bf1ddecf75fb798e0e165932c06cd93e",
          // The variant whose Guards paragraph said the clear with no file named clears a
          // switch everywhere it is recorded (from a chat it now leaves the shared file).
          "sha256:b0f5e39317a501be8567bbb0ecbdff651116abc28a500b9c451b732ca8f2e088",
          // The variant whose Guards setters passed the person's words (--person-words);
          // they now name the message the person asked in (--message <id>).
          "sha256:b87a3ec2c39cb24074c6fa37f626e9d150d435d18069fbd0c762fdbd70719c5c",
          // The variant 2.11.3 shipped, whose Documentation section and Copilot guide
          // line named this repository's docs/ folder, before AI-DLC's own files moved
          // into aidlc/.aidlc-engine/.
          "sha256:a885fe6b7137ba16e0c24ce168b30ef5c780fe9991fc2d6bdff10cc15ad83c05",
          // The variant 2.11.4 shipped, before AI-DLC's own files moved into aidlc/.aidlc-engine/ and before its
          // copy commands started Bun with the copy launch's two options.
          "sha256:7b09e1c003a983ea0c328b7935b2305f35efb8a0927a0bc9f0f7c21c6b3e13d4",
          // The variant whose harness-neutral bullet said to keep the trees in sync via the
          // framework's packaging, a step no install has.
          "sha256:3788572f0e0e2517f972530a6c56c58bc5cfa247fa073ead67edad72558d14a2",
          // The variant whose harness-neutral bullet named `config --harness` and doctor,
          // before the onboarding named a Unit's own diary and said how often the gate
          // sensors run.
          "sha256:9c7c200c0c81a80521a1e6e583406f4ee8c7ac0a88ebec831164720b424ab41d",
          // The copy channel's variant before its commands wrote the copy launch's config
          // argument in double quotes.
          "sha256:c7ff84da21250d01ebcda751857e50b7b9d55b438adafa68b72eb540707d275f",
        ],
      },
    },
  ],

  // Same core projection as claude, into .aidlc/. The runtime files ARE
  // core (the conductor adopts them inline from .aidlc/agents/); the
  // Copilot-native agent copies in .github/agents/ are emitted.
  coreDirs: [
    { src: "tools", dst: "tools" },
    { src: "aidlc-common", dst: "aidlc-common" },
    { src: "knowledge", dst: "knowledge" },
    { src: "sensors", dst: "sensors" },
    { src: "scopes", dst: "scopes" },
    { src: "agents", dst: "agents" },
    { src: "hooks", dst: "hooks" },
    // NO skills/ inside the engine dir: Copilot discovers project skills at
    // .github/skills/ only, so emit composes the whole skill set there
    // (orchestrator + runners + session skills) from core — the codex idiom.
  ],

  harnessFiles: [
    // The hook adapter, beside the core hook bodies it pipes into.
    { src: "hooks/aidlc-copilot-adapter.ts", dst: "hooks/aidlc-copilot-adapter.ts" },
    { src: "dot-gitignore", dst: ".gitignore", projectRoot: true },
    // The VS Code settings AI-DLC adds when absent (the jsonc-settings integration).
    { src: "dot-vscode-settings.json", dst: ".vscode/settings.json", projectRoot: true },
  ],

  // AGENTS.md at the project root — both Copilot surfaces auto-read it.
  onboarding: { dst: "AGENTS.md", projectRoot: true, fills: onboardingFills },

  // .aidlc/ is AIDLC's own dir; core's rules/ name has nothing to collide with.
  rulesRename: null,

  // Runners are typed-only on both surfaces: a typed `/aidlc-<runner>` still
  // runs, the agent never starts one itself, and their descriptions stay out of
  // Copilot's skill list. A headless `copilot -p` run hands the typed line to
  // the agent as text, so the root AGENTS.md tells it to read the runner file.
  runnerFrontmatterAdditions: ["disable-model-invocation: true"],

  // VS Code's run_in_terminal tool keeps a result whole only up to 20,000
  // characters (MAX_OUTPUT_LENGTH in microsoft/vscode src/vs/workbench/contrib/
  // terminalContrib/chatAgentTools/browser/outputHelpers.ts). A longer one is
  // saved to a file and the chat and the PostToolUse hook get a 500-character
  // preview and the tail, so the adapter cannot read the directive (#1411).
  // 19,000 bytes are never more than 19,000 characters, which leaves room for
  // the newline and anything the terminal adds.
  directiveMaxBytes: 19000,

  // Copilot discovers project skills at .github/skills/ (and .agents/skills/,
  // .claude/skills/) — never inside .aidlc/. emit.ts composes the full skill
  // tree there from runner-gen's render fns; graph compile still runs.
  skipRunnerGen: true,

  emit,

  // Copilot recognizes .plugin/plugin.json as a native plugin manifest.
  // The harnessDir-derived ".aidlc-plugin" default is not a discovery path.
  plugin: { manifestDir: ".plugin", kind: "store" },
};

export default manifest;
