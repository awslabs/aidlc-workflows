// covers: file:harness/antigravity/manifest.ts
// covers: file:harness/antigravity/emit.ts
//
// Verifies the Antigravity copy and native-release projections emit the split
// .aidlc/ + .agents/ layout cleanly, keep core tool/hook scripts byte-shared
// with Claude, and rewrite hook commands onto `aidlc engine adapter antigravity`.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";

const COPY_ROOT = join(REPO_ROOT, "dist", "antigravity");
const NATIVE_ROOT = join(REPO_ROOT, "dist-release", "antigravity");

describe("antigravity packaging parity", () => {
  test("copy channel emits .aidlc engine and .agents discovery surfaces", () => {
    expect(existsSync(join(COPY_ROOT, ".aidlc", "hooks", "aidlc-antigravity-adapter.ts"))).toBe(true);
    expect(existsSync(join(COPY_ROOT, ".aidlc", "onboarding.md"))).toBe(true);
    expect(existsSync(join(COPY_ROOT, ".agents", "hooks.json"))).toBe(true);
    expect(existsSync(join(COPY_ROOT, ".agents", "skills", "aidlc", "SKILL.md"))).toBe(true);
    expect(existsSync(join(COPY_ROOT, ".agents", "rules", "aidlc-onboarding.md"))).toBe(true);
    expect(existsSync(join(COPY_ROOT, "AGENTS.md"))).toBe(true);

    const hooks = JSON.parse(readFileSync(join(COPY_ROOT, ".agents", "hooks.json"), "utf-8")) as {
      aidlc: Record<string, unknown[]>;
    };
    expect(Object.keys(hooks.aidlc).sort()).toEqual([
      "PostToolUse",
      "PreInvocation",
      "PreToolUse",
      "SessionStart",
      "Stop",
    ]);
    const copyText = JSON.stringify(hooks);
    expect(copyText).toContain("cd .. && bun ");
    expect(copyText).toContain(".aidlc/hooks/aidlc-antigravity-adapter.ts");
  });

  test("native release rewrites adapter invocations and removes bun calls from hooks.json", () => {
    const hooksRaw = readFileSync(join(NATIVE_ROOT, ".agents", "hooks.json"), "utf-8");
    expect(hooksRaw).toContain("aidlc engine adapter antigravity session-start");
    expect(hooksRaw).toContain("aidlc engine adapter antigravity pre-invocation");
    expect(hooksRaw).toContain("aidlc engine adapter antigravity guard-tool-call");
    expect(hooksRaw).toContain("aidlc engine adapter antigravity post-tool");
    expect(hooksRaw).toContain("aidlc engine adapter antigravity continue-workflow");
    expect(hooksRaw).not.toContain("bun ");
  });

  test("shared neutral AGENTS.md is byte-identical to codex", () => {
    const antiAgents = readFileSync(join(COPY_ROOT, "AGENTS.md"), "utf-8");
    const codexAgents = readFileSync(join(REPO_ROOT, "dist", "codex", "AGENTS.md"), "utf-8");
    expect(antiAgents).toBe(codexAgents);
  });

  test("core hook bodies stay byte-identical to claude", () => {
    for (const file of ["aidlc-validate-state.ts", "aidlc-review-freeze.ts", "aidlc-reviewer-scope.ts"]) {
      const anti = readFileSync(join(COPY_ROOT, ".aidlc", "hooks", file));
      const claude = readFileSync(join(REPO_ROOT, "dist", "claude", ".claude", "hooks", file));
      expect(anti.equals(claude), file).toBe(true);
    }
  });
});
