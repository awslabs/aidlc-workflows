// covers: subcommand:aidlc-state:set, function:setField, function:setFieldStrict, function:setOrInsertField
//
// A state value that holds `$1`, `$&`, "$`", `$'` or `$$` (a price, a shell
// variable, a regex) is written as typed. String.replace reads those as
// replacement patterns, so before this the line took parts of the file, or
// its own label, in place of what the person or the tool wrote.

import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setOrInsertField, setFieldStrict } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { setField } from "../../dist/claude/.claude/tools/aidlc-record-core.ts";
import {
  cleanupTestProject,
  createTestProject,
  seededStateFile,
  seedStateFile,
} from "../harness/fixtures.ts";
import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const STATE = join(import.meta.dir, "..", "..", "dist", "claude", ".claude", "tools", "aidlc-state.ts");
const VALUE = "cost is $1 per call, $& in total, see $` and $' at the end, $$5 left";
const CONTENT = "# State\n\n## Runtime State\n\n- **Next Action**: Initialize state file\n- **Status**: Running\n";
const EXPECTED = `# State\n\n## Runtime State\n\n- **Next Action**: ${VALUE}\n- **Status**: Running\n`;

// `set` is the direct writer the state-transition fence guards; the test opens
// it the way other state tests do. No chat names itself to the tool: a run
// from inside a host's own chat would otherwise lend the tool that chat.
const env: Record<string, string | undefined> = { ...process.env, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1" };
for (const key of ["AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PID", "CODEX_THREAD_ID", "KIRO_SESSION_ID"]) {
  delete env[key];
}

let proj: string | undefined;
afterEach(() => {
  cleanupTestProject(proj);
  proj = undefined;
});

describe("a state value with dollar signs is written as typed", () => {
  test("setField", () => {
    expect(setField(CONTENT, "Next Action", VALUE)).toBe(EXPECTED);
  });

  test("setFieldStrict", () => {
    expect(setFieldStrict(CONTENT, "Next Action", VALUE)).toBe(EXPECTED);
  });

  test("setOrInsertField on a field that is already there", () => {
    expect(setOrInsertField(CONTENT, "## Runtime State", "Next Action", VALUE)).toBe(EXPECTED);
  });

  test("aidlc-state.ts set leaves the rest of the file as it was", () => {
    proj = createTestProject();
    seedStateFile(proj, "state-init-active.md");
    const before = readFileSync(seededStateFile(proj), "utf-8");

    const res = spawnSync(process.execPath, [STATE, "set", `Next Action=${VALUE}`, "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      cwd: proj,
      env,
    });

    expect(res.status).toBe(0);
    const after = readFileSync(seededStateFile(proj), "utf-8");
    expect(after).toBe(before.replace("- **Next Action**: Initialize state file", () => `- **Next Action**: ${VALUE}`));
  });
});
