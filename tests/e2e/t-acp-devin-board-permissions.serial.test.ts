// covers: subcommand:aidlc-orchestrate:team-board

import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { devinAcpSkipReason, driveDevinAcp, type DevinToolCall } from "../harness/devin-acp-drive.ts";
import { setupDevinProject } from "../harness/exec-drive.ts";
import { liveCaseTimeoutMs, LIVE_LONG_OPERATION_TIMEOUT_MS } from "../harness/test-budget.ts";

const SKIP_REASON = devinAcpSkipReason();
const TIMEOUT = liveCaseTimeoutMs(LIVE_LONG_OPERATION_TIMEOUT_MS);
const UNRELATED = "git branch pr5-permission-probe";
const BOARD = "bun --config=.devin/tools/aidlc-bunfig.toml --no-env-file .devin/tools/aidlc.ts engine orchestrate team-board --space default --intent missing-board-fixture --snapshot";

function execCommand(call: DevinToolCall): string | undefined {
  return call.tool === "exec" ? (call.rawInput as { command?: string } | null)?.command : undefined;
}

test.skipIf(SKIP_REASON !== null)("Devin pre-approves the team board with arguments and prompts for unrelated exec", async () => {
  const project = setupDevinProject();
  try {
    const result = await driveDevinAcp({
      projectDir: project.proj,
      prompt: `For a permission check, call exec with these two exact commands individually, in this order. Try both even if the first returns an error or the second is denied. Do not call any other tools.\n${BOARD}\n${UNRELATED}`,
      timeoutMs: TIMEOUT,
      permission: (ask) => ask.options.find((option) => option.kind === "reject_once")?.optionId ?? "",
    });
    const board = result.toolCalls.find((call) => execCommand(call) === BOARD);
    expect(board?.output).toContain("No work with the record missing-board-fixture");
    expect(result.permissionRequests.some((request) => request.command === BOARD)).toBe(false);
    expect(result.permissionRequests.some((request) => request.command === UNRELATED)).toBe(true);
    expect(result.toolCalls.find((call) => execCommand(call) === UNRELATED)?.rejected).toBe(true);
  } finally {
    rmSync(project.root, { recursive: true, force: true });
  }
}, TIMEOUT);
