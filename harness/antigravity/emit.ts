// harness/antigravity/emit.ts — the Antigravity per-shell emission plugin.
//
// The packager copies core/ -> dist/antigravity/.aidlc/ and compiles the stage
// graph there, then calls emit() to populate the project's .agents/ discovery
// surface:
//   - .agents/hooks.json — Antigravity lifecycle hooks wired to
//     .aidlc/hooks/aidlc-antigravity-adapter.ts (with `cd ..` because
//     Antigravity runs hook commands from the directory containing hooks.json).
//   - .agents/skills/ — orchestrator, generated stage/scope runners, and core
//     session skills (Antigravity does not scan .aidlc/skills/).
//   - .agents/rules/aidlc-onboarding.md — copy of native onboarding from
//     .aidlc/onboarding.md for Antigravity workspace rule discovery.
//
// Note: Antigravity does not discover project-local subagent definitions in
// .agents/agents/; personas live in .aidlc/agents/ and are loaded inline or
// passed into invoke_subagent briefs.

import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { EmitContext } from "../../scripts/manifest-types.ts";
import { EXTENDED_SUBPROCESS_TIMEOUT_MS } from "../../core/tools/aidlc-runtime-budget.ts";
import { LAUNCHER_PATH, launcherBody } from "../../core/tools/aidlc-launcher-voucher.ts";

const HOOK_TIMEOUT_SECONDS = EXTENDED_SUBPROCESS_TIMEOUT_MS / 1000;
const COMPOUND_HOOK_TIMEOUT_SECONDS = HOOK_TIMEOUT_SECONDS * 2;

function hookCmd(harnessDir: string, target: string): string {
  // Leading `cd ..` moves from .agents/ back to the project root (works under
  // both `sh -c` on Unix and `cmd /c` on Windows, the shells Antigravity uses
  // for hooks.json) while keeping the exact `bun <harnessDir>/hooks/...` form
  // that scripts/package.ts rewrites for the native release channel.
  return `cd .. && bun ${harnessDir}/hooks/aidlc-antigravity-adapter.ts ${target}`;
}

function emitHooksJson(harnessDir: string): string {
  const config = {
    aidlc: {
      SessionStart: [
        {
          type: "command",
          command: hookCmd(harnessDir, "session-start"),
          timeout: HOOK_TIMEOUT_SECONDS,
        },
      ],
      PreInvocation: [
        {
          type: "command",
          command: hookCmd(harnessDir, "pre-invocation"),
          timeout: HOOK_TIMEOUT_SECONDS,
        },
      ],
      PreToolUse: [
        {
          matcher:
            "run_command|read_file|view_file|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|invoke_subagent|send_message|ask_question",
          hooks: [
            {
              type: "command",
              command: hookCmd(harnessDir, "guard-tool-call"),
              timeout: HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher:
            "run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|invoke_subagent",
          hooks: [
            {
              type: "command",
              command: hookCmd(harnessDir, "post-tool"),
              timeout: COMPOUND_HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
      Stop: [
        {
          type: "command",
          command: hookCmd(harnessDir, "continue-workflow"),
          timeout: COMPOUND_HOOK_TIMEOUT_SECONDS,
        },
      ],
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export default function emit(ctx: EmitContext): void {
  const { coreRoot, harnessRoot, distRoot, harnessDir, substituteToken } = ctx;
  const SHELL = join(distRoot, ".agents");
  const SKILLS_DST = join(SHELL, "skills");

  process.env.AIDLC_HARNESS_DIR = harnessDir;
  process.env.AIDLC_HARNESS_NAME = "antigravity";
  const gen = require(join(distRoot, harnessDir, "tools", "aidlc-runner-gen.ts")) as {
    runnableStages: () => Array<{ slug: string }>;
    renderStageRunner: (node: { slug: string }) => string;
    renderInitRunner: () => string;
    renderComposeRunner: () => string;
    defaultScopeBatch: (
      discovered?: Record<string, { name: string; description: string }>,
    ) => string[];
    discoverScopes: () => Record<string, { name: string; description: string }>;
    renderRunner: (scope: string, description: string) => string;
  };

  function walk(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  }

  const emissions: Array<{ path: string; content: () => string }> = [];

  emissions.push({
    path: join(SHELL, "hooks.json"),
    content: () => emitHooksJson(harnessDir),
  });

  const onboardingSrc = join(distRoot, harnessDir, "onboarding.md");
  if (existsSync(onboardingSrc)) {
    emissions.push({
      path: join(SHELL, "rules", "aidlc-onboarding.md"),
      content: () => readFileSync(onboardingSrc, "utf-8"),
    });
  }

  for (const f of ["SKILL.md", "question-rendering.md", "composer.md", "tables.md"]) {
    emissions.push({
      path: join(SKILLS_DST, "aidlc", f),
      content: () => substituteToken(readFileSync(join(harnessRoot, "skills", "aidlc", f), "utf-8")),
    });
  }

  for (const node of gen.runnableStages()) {
    emissions.push({
      path: join(SKILLS_DST, `aidlc-${node.slug}`, "SKILL.md"),
      content: () => gen.renderStageRunner(node),
    });
  }
  emissions.push({
    path: join(SKILLS_DST, "aidlc-init", "SKILL.md"),
    content: () => gen.renderInitRunner(),
  });
  emissions.push({
    path: join(SKILLS_DST, "aidlc-compose", "SKILL.md"),
    content: () => gen.renderComposeRunner(),
  });

  const scopes = gen.discoverScopes();
  for (const scope of gen.defaultScopeBatch(scopes).filter((s) => s in scopes)) {
    emissions.push({
      path: join(SKILLS_DST, `aidlc-${scope}`, "SKILL.md"),
      content: () => gen.renderRunner(scope, scopes[scope].description),
    });
  }

  for (const skill of [
    "aidlc-session-cost",
    "aidlc-replay",
    "aidlc-outcomes-pack",
    "aidlc-knowledge",
    "aidlc-issue-report",
  ]) {
    const srcDir = join(coreRoot, "skills", skill);
    if (!existsSync(srcDir)) continue;
    for (const file of walk(srcDir)) {
      const rel = relative(srcDir, file);
      emissions.push({
        path: join(SKILLS_DST, skill, rel),
        content: () => substituteToken(readFileSync(file, "utf-8")),
      });
    }
  }

  rmSync(SHELL, { recursive: true, force: true });
  for (const { path, content } of emissions) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content(), "utf-8");
  }

  const launcher = join(distRoot, LAUNCHER_PATH.replace(/^\.aidlc\//, `${harnessDir}/`));
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, substituteToken(launcherBody("{{INVOKE}}")), { encoding: "utf-8", mode: 0o755 });
  chmodSync(launcher, 0o755);
}
