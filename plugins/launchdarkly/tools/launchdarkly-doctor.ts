// launchdarkly plugin doctor check: read-only. Confirms the files compose put
// in the install are still there and prints the plugin doctor JSON contract.
// The LaunchDarkly MCP server is the person's own tool setup, configured per
// harness and often per user, so this check does not look for it; each stage
// checks the connection when it starts.

import { existsSync } from "node:fs";
import { join } from "node:path";

const projectDir = process.env.AIDLC_PROJECT_DIR ?? process.cwd();
const harnessDir = process.env.AIDLC_HARNESS_DIR ?? ".claude";
const harnessRoot = join(projectDir, harnessDir);
// The person's entry in the harness this check runs in: Codex's is $aidlc.
const entry = harnessDir === ".codex" ? "$aidlc" : "/aidlc";
const fix = `Run \`${entry} plugin sync\` (or re-run the plugin's \`hooks/compose.ts\`).`;

function installed(
  relativePath: string,
  severity: "error" | "advisory",
): { pass: boolean; label: string; fix: string; severity: "error" | "advisory" } {
  return {
    pass: existsSync(join(harnessRoot, relativePath)),
    label: `${relativePath} installed`,
    fix,
    severity,
  };
}

const checks = [
  installed("tools/aidlc-sensor-launchdarkly-plan-check.ts", "error"),
  installed("sensors/aidlc-launchdarkly-plan-check.md", "error"),
  installed("agents/launchdarkly-release-agent.md", "advisory"),
  installed("agents/launchdarkly-agentcontrol-agent.md", "advisory"),
  installed("knowledge/launchdarkly-release-agent/release-autopilot.md", "advisory"),
  installed("knowledge/launchdarkly-agentcontrol-agent/agentcontrol.md", "advisory"),
  installed("scopes/launchdarkly-release.md", "advisory"),
];

process.stdout.write(`${JSON.stringify({ checks })}\n`);
