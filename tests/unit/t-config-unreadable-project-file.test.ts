// covers: tool:aidlc-init
//
// A file in the project that this user may not read (a backup left in
// .kiro/agents by a tool run as another user, a file whose permissions were
// changed by hand) stops a refresh, which copies the project's own agent,
// stage and skill files beside the release and reads AI-DLC's install record
// and the project's Claude Code settings. The stop names that file and says to
// make it readable, then run the same command, instead of the raw error with
// its temporary folder (or a settings file "not valid JSON") and a fix that asks
// for release files or a harness and stops the same way again. The file is left
// as it is, and once it can be read the same command goes through.

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
// The release tree each harness row is set up from.
const SOURCES = { kiro: "kiro-ide", claude: "claude" } as const;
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

type Harness = keyof typeof SOURCES;

function config(project: string, scratch: string, harness: Harness): { status: number; out: string } {
  const result = spawnSync(process.execPath, [
    INIT, "config", "--project-dir", project, "--from", join(REPO_ROOT, "dist-release", SOURCES[harness]),
    "--harness", harness, "--mcp", "none", "--yes",
  ], {
    cwd: project,
    encoding: "utf-8",
    timeout: NATIVE_STARTUP_TIMEOUT_MS,
    env: { ...process.env, HOME: join(scratch, "home"), KIRO_HOME: join(scratch, "kiro-home"), TMPDIR: scratch },
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// Sets a project up for `harness`, makes `rel` unreadable (writing `content`
// first when given), refreshes, and checks the stop names it; then makes it
// readable again and checks the same command goes through.
function stopsNaming(harness: Harness, rel: string, content?: string): void {
  const project = temp("aidlc-unreadable-project-");
  const scratch = temp("aidlc-unreadable-tmp-");
  expect(spawnSync("git", ["init", "-q", project]).status).toBe(0);
  const setup = config(project, scratch, harness);
  expect(setup.status, setup.out).toBe(0);
  const file = join(project, rel);
  if (content !== undefined) writeFileSync(file, content);
  const before = readFileSync(file, "utf-8");
  chmodSync(file, 0o000);
  try {
    const refresh = config(project, scratch, harness);
    expect(refresh.status, refresh.out).toBe(4);
    expect(refresh.out).toContain(`error: AI-DLC isn't allowed to read ${rel}`);
    expect(refresh.out).toContain(`fix: make ${rel} readable, then run \``);
    expect(refresh.out).toContain(`--harness ${harness} --mcp none --yes\` again`);
    expect(refresh.out).not.toContain("pass --from the release files");
    expect(refresh.out).not.toContain("not valid JSON");
    expect(refresh.out).not.toContain(scratch);
  } finally {
    chmodSync(file, 0o644);
  }
  expect(readFileSync(file, "utf-8")).toBe(before);
  const again = config(project, scratch, harness);
  expect(again.status, again.out).toBe(0);
}

describe("a project file config cannot read", () => {
  test.skipIf(!PERMISSIONS)("stops a refresh naming the file, and the same command goes through once it can be read", () => {
    stopsNaming("kiro", ".kiro/agents/notes.json.bak", "{}\n");
  });

  test.skipIf(!PERMISSIONS)("names AI-DLC's own install record when it cannot be read", () => {
    stopsNaming("kiro", ".kiro/tools/data/aidlc-manifest.json");
  });

  test.skipIf(!PERMISSIONS)("names Claude Code's settings file when it cannot be read, not as invalid JSON", () => {
    stopsNaming("claude", ".claude/settings.json");
  });
});
