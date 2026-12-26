// harness/hermes/emit.ts — the Hermes imperative emission plugin.
// 
// Hermes uses a skill system similar to opencode. This emitter generates
// the native Hermes surfaces that the declarative manifest can't express:
// - Hermes skill definitions (.hermes/skills/)
// - Hermes agent files (.hermes/agents/)
// - Hermes hook registration (.hermes/hooks/aidlc-hermes-hooks.json)
// - Project-root AGENTS.md (handled by onboarding)

import type { EmitContext } from "../../scripts/manifest-types.ts";
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

function emit(ctx: EmitContext): void {
  const { distRoot, harnessDir, coreRoot, harnessRoot, substituteToken } = ctx;

  // 1. Emit the orchestrator skill and supporting skill files
  // These go to .hermes/skills/aidlc/
  const skillsDir = join(distRoot, harnessDir, "skills", "aidlc");
  mkdirSync(skillsDir, { recursive: true });

  // Orchestrator skill
  const orchestratorSkill = readFileSync(join(harnessRoot, "skills", "aidlc", "SKILL.md"), "utf-8");
  writeFileSync(join(skillsDir, "SKILL.md"), substituteToken(orchestratorSkill));

  // Question rendering
  const questionRendering = readFileSync(join(harnessRoot, "skills", "aidlc", "question-rendering.md"), "utf-8");
  writeFileSync(join(skillsDir, "question-rendering.md"), substituteToken(questionRendering));

  // Composer
  const composer = readFileSync(join(harnessRoot, "skills", "aidlc", "composer.md"), "utf-8");
  writeFileSync(join(skillsDir, "composer.md"), substituteToken(composer));

  // Tables
  const tables = readFileSync(join(harnessRoot, "skills", "aidlc", "tables.md"), "utf-8");
  writeFileSync(join(skillsDir, "tables.md"), substituteToken(tables));

  // 2. Emit session skills
  const sessionSkills = [
    "aidlc-session-cost",
    "aidlc-replay",
    "aidlc-outcomes-pack",
    "aidlc-issue-report",
    "aidlc-knowledge",
  ];

  for (const skill of sessionSkills) {
    const skillSrc = join(coreRoot, "skills", skill);
    const skillDst = join(distRoot, harnessDir, "skills", skill);
    mkdirSync(skillDst, { recursive: true });
    
    if (existsSync(join(skillSrc, "SKILL.md"))) {
      const content = readFileSync(join(skillSrc, "SKILL.md"), "utf-8");
      writeFileSync(join(skillDst, "SKILL.md"), substituteToken(content));
    }
  }

  // 3. Emit agent files to .hermes/agents/
  const agentsSrc = join(coreRoot, "agents");
  const agentsDst = join(distRoot, harnessDir, "agents");
  mkdirSync(agentsDst, { recursive: true });

  if (existsSync(agentsSrc)) {
    for (const file of readdirSync(agentsSrc)) {
      if (file.endsWith(".md")) {
        const content = readFileSync(join(agentsSrc, file), "utf-8");
        writeFileSync(join(agentsDst, file), substituteToken(content));
      }
    }
  }

  // 4. Emit hook registration file for Hermes
  // Hermes uses a JSON hook registration format
  const hooksDir = join(distRoot, harnessDir, "hooks");
  mkdirSync(hooksDir, { recursive: true });

  const hookRegistration = {
    version: "1",
    hooks: [
      {
        event: "UserPromptSubmit",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts record-human-turn`,
      },
      {
        event: "PreToolUse",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts guard-tool-call`,
      },
      {
        event: "PostToolUse",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts post-tool`,
      },
      {
        event: "SessionStart",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts session-start`,
      },
      {
        event: "Stop",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts stop`,
      },
      {
        event: "SubagentStart",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts subagent-start`,
      },
      {
        event: "SubagentStop",
        command: `bun ${harnessDir}/hooks/aidlc-hermes-adapter.ts log-subagent`,
      },
    ],
  };

  writeFileSync(
    join(hooksDir, "aidlc-hermes-hooks.json"),
    JSON.stringify(hookRegistration, null, 2)
  );

  // 5. Emit the hook adapter (copied from harnessFiles, but ensure it's in dist)
  // The adapter is copied via harnessFiles, but we need to ensure it exists
  const adapterSrc = join(harnessRoot, "hooks", "aidlc-hermes-adapter.ts");
  const adapterDst = join(distRoot, harnessDir, "hooks", "aidlc-hermes-adapter.ts");
  if (existsSync(adapterSrc)) {
    const content = readFileSync(adapterSrc, "utf-8");
    writeFileSync(adapterDst, substituteToken(content));
  }

  // 6. Emit native root integrations (trust seed, etc.)
  // For Hermes, we don't have native-only root integrations yet

  // 7. Emit harness.json for runtime
  const harnessData = {
    name: "hermes",
    harnessDir,
    directiveMaxBytes: 28000,
    questionOptions: 5,
    tierFlavor: "hermes",
    rulesRename: null,
    statusLine: null,
  };
  writeFileSync(
    join(distRoot, harnessDir, "tools", "data", "harness.json"),
    JSON.stringify(harnessData, null, 2)
  );
}

export default emit;