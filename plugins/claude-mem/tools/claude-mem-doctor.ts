// Read-only doctor check for the claude-mem plugin.
// Reports installed plugin files without requiring the local worker to run.
import { existsSync } from "node:fs";
import { join } from "node:path";

const projectDir = process.env.AIDLC_PROJECT_DIR ?? process.cwd();
const harnessDir = process.env.AIDLC_HARNESS_DIR ?? ".claude";
const harnessRoot = join(projectDir, harnessDir);
const entry = harnessDir === ".codex" ? "$aidlc" : "/aidlc";
const fix = `Run \`${entry} plugin sync\` (or re-run the plugin's \`hooks/compose.ts\`).`;

function installed(
  relativePath: string,
  severity: "error" | "advisory",
): {
  pass: boolean;
  label: string;
  fix: string;
  severity: "error" | "advisory";
} {
  return {
    pass: existsSync(join(harnessRoot, relativePath)),
    label: `${relativePath} installed`,
    fix,
    severity,
  };
}

const checks = [installed("tools/claude-mem.ts", "error")];

process.stdout.write(`${JSON.stringify({ checks })}\n`);
