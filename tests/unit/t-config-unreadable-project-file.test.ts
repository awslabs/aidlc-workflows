// covers: tool:aidlc-init
//
// A file in the project that this user may not read (a backup left in
// .kiro/agents by a tool run as another user, a file whose permissions were
// changed by hand) stops a refresh, which copies the project's own agent,
// stage and skill files beside the release. The stop names that file and how
// to go on, then the same command, instead of the copy's raw error with its
// temporary folder and a fix that asks for release files or a harness and
// stops the same way again. The file is left as it is, and once it can be read
// the same command goes through.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const SOURCE = join(REPO_ROOT, "dist-release", "kiro-ide");
// Permissions do not stop root, and Windows does not take a mode for them.
const PERMISSIONS = process.platform !== "win32" && process.getuid?.() !== 0;

const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

function temp(prefix: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  temporary.push(path);
  return path;
}

function config(project: string, scratch: string): { status: number; out: string } {
  const result = spawnSync(process.execPath, [
    INIT, "config", "--project-dir", project, "--from", SOURCE, "--harness", "kiro", "--mcp", "none", "--yes",
  ], {
    cwd: project,
    encoding: "utf-8",
    timeout: NATIVE_STARTUP_TIMEOUT_MS,
    env: { ...process.env, KIRO_HOME: join(scratch, "kiro-home"), TMPDIR: scratch },
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

describe("a project file config cannot read", () => {
  test.skipIf(!PERMISSIONS)("stops a refresh naming the file, and the same command goes through once it can be read", () => {
    const project = temp("aidlc-unreadable-project-");
    const scratch = temp("aidlc-unreadable-tmp-");
    expect(spawnSync("git", ["init", "-q", project]).status).toBe(0);
    const setup = config(project, scratch);
    expect(setup.status, setup.out).toBe(0);
    const backup = join(project, ".kiro", "agents", "notes.json.bak");
    writeFileSync(backup, "{}\n");
    chmodSync(backup, 0o000);
    try {
      const refresh = config(project, scratch);
      expect(refresh.status, refresh.out).toBe(4);
      expect(refresh.out).toContain("error: AI-DLC isn't allowed to read .kiro/agents/notes.json.bak");
      expect(refresh.out).toContain(
        "fix: make .kiro/agents/notes.json.bak readable (or move it out of the project if you don't need it), then run `",
      );
      expect(refresh.out).toContain("--harness kiro --mcp none --yes` again");
      expect(refresh.out).not.toContain("pass --from the release files");
      expect(refresh.out).not.toContain(scratch);
    } finally {
      chmodSync(backup, 0o644);
    }
    expect(readFileSync(backup, "utf-8")).toBe("{}\n");
    const again = config(project, scratch);
    expect(again.status, again.out).toBe(0);
  });
});
