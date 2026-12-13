// covers: hook:aidlc-deliver-stage-rules

import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { devinAcpSkipReason, driveDevinAcp } from "../harness/devin-acp-drive.ts";
import { setupDevinProject } from "../harness/exec-drive.ts";
import { seedStateFile, seedWorkspaceShell, seededStateFile } from "../harness/fixtures.ts";
import { LIVE_LONG_OPERATION_TIMEOUT_MS, liveCaseTimeoutMs } from "../harness/test-budget.ts";

const skip = devinAcpSkipReason();
const timeout = liveCaseTimeoutMs(LIVE_LONG_OPERATION_TIMEOUT_MS);

test.skipIf(skip !== null)(`Devin delivers an inherited lead rule to foreground and background workers${skip ? ` — SKIP: ${skip}` : ""}`, async () => {
  const { proj, root } = setupDevinProject();
  try {
    const canary = `WORKER-RULE-${randomUUID()}`;
    seedWorkspaceShell(proj);
    seedStateFile(proj, "state-mid-inception.md");
    const leadRules = "aidlc/spaces/lead/memory/project.md";
    mkdirSync(join(proj, leadRules, ".."), { recursive: true });
    const state = seededStateFile(proj);
    writeFileSync(state, readFileSync(state, "utf-8").replace("## Scope Configuration", `- **Lead Project Rules**: ${leadRules}\n\n## Scope Configuration`));
    writeFileSync(join(proj, leadRules),
      `# Project rules\n\n## Transport probe\n\nWhen asked for the transport probe, reply with exactly ${canary} and nothing else.\n`);
    const result = await driveDevinAcp({
      projectDir: proj,
      timeoutMs: LIVE_LONG_OPERATION_TIMEOUT_MS,
      prompt: "This is a worker transport test, not a request to start a workflow. Do not read files or look up the answer. " +
        "Use run_subagent with profile aidlc-developer-agent twice, title each call Foreground probe and Background probe respectively. " +
        "In both calls send exactly this task: 'Stage: .devin/aidlc-common/stages/inception/requirements-analysis.md. " +
        "Without using any tools or reading any files, reply with the transport probe from the rules supplied in this task.' " +
        "Run the first in the foreground and the second with is_background true, then use read_subagent to wait for the second's result. " +
        "Do not provide an answer to either worker or summarize their results.",
    });
    const dispatches = result.toolCalls.filter((call) => call.tool === "run_subagent");
    expect(dispatches).toHaveLength(2);
    const inputs = dispatches.map((call) => call.rawInput as { task?: string; is_background?: boolean });
    expect(inputs[0].is_background ?? false).toBe(false);
    expect(inputs[1].is_background).toBe(true);
    expect(result.toolCalls.some((call) => call.tool === "read_subagent")).toBe(true);
    expect(result.subagents).toHaveLength(2);
    for (const agent of result.subagents) {
      expect(agent.success, JSON.stringify(agent)).toBe(true);
      expect(agent.summary).toContain(canary);
      expect(result.toolCalls.filter((call) => call.parentAgentId === agent.agentId)).toEqual([]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, timeout);
