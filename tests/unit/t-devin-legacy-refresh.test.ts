// covers: tool:aidlc-init, function:ensureWorkspaceEngineFolder, function:refreshActiveMemoryCopy

import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { activeMemoryCopyHeader } from "../../core/tools/aidlc-includes.ts";
import { isAddress } from "../../core/tools/aidlc-unit-teams.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";

const scratch: string[] = [];
const copy = join(REPO_ROOT, "dist/devin");
const native = join(REPO_ROOT, "dist-release/devin");
const init = join(REPO_ROOT, "core/tools/aidlc-init.ts");
const local = "aidlc/repos.local.json";
const memory = "aidlc/spaces/default/memory/project.md";
const engine = "aidlc/.aidlc-engine";
const oldMemory = "aidlc/active-memory";
const oldSessions = "aidlc/.aidlc-sessions";
const question = "questions/legacy-session.json";
const marker = '{"context":"question kept byte for byte"}\n';
const authored = "# Project rules\n\n## Authored rule\n\nKeep the checkout's own policy.\n";

afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

for (const [channel, source] of [["copy", copy], ["native", native]]) {
  test(`${channel} refresh adopts the old Devin ignore file and keeps authored files while migrating local records`, () => {
    const root = mkdtempSync(join(tmpdir(), "Devin legacy workspace "));
    scratch.push(root);
    const project = join(root, "project with spaces");
    cpSync(copy, project, { recursive: true });
    const env = {
      ...process.env,
      AIDLC_PROJECT_DIR: project,
      AIDLC_INSTALL_ROOT: join(root, "machine"),
      AIDLC_BIN_DIR: join(root, "bin"),
    };
    function run(command: string, args: string[], code = 0): string {
      const result = spawnSync(command, args, { cwd: project, env, encoding: "utf-8", timeout: NATIVE_FIXTURE_SETUP_TIMEOUT_MS });
      expect(result.status, `${result.stdout}${result.stderr}${result.error ?? ""}`).toBe(code);
      return result.stdout;
    }
    function put(rel: string, text: string): void {
      mkdirSync(join(project, rel, ".."), { recursive: true });
      writeFileSync(join(project, rel), text);
    }
    const read = (rel: string) => readFileSync(join(project, rel), "utf-8");
    run("git", ["init", "-q"]);
    cpSync(join(REPO_ROOT, "tests/fixtures/devin-legacy.gitignore"), join(project, ".gitignore"));
    const pointer = ".devin/rules/aidlc.md";
    const oldPointer = read(pointer)
      .replaceAll(`${engine}/active-memory/`, `${oldMemory}/`)
      .replace(" A worker receives the stage's\nrule bundle in its brief, not by preloading this pointer.", "");
    put(pointer, channel === "native" ? oldPointer.replaceAll("\n", "\r\n") : oldPointer);
    put(".devin/rules/project-custom.md", "# The team's own Devin rule\n");
    put("AGENTS.md", "# Project's own instructions\n");
    put(memory, authored);
    put(`${oldMemory}/project.md`, activeMemoryCopyHeader("default", "project.md") + "old generated copy\n");
    put(`${oldMemory}/team.md`, "The team left its own notes here.\n");
    put(`${oldSessions}/${question}`, marker);
    put("aidlc/.aidlc-clone-id", "0123456789ab\nlegacy-host\n");
    put(local, '{"repos":[]}\n');

    const invoked = channel === "native" ? init : join(project, ".devin/tools/aidlc.ts");
    const args = ["config", "--project-dir", project, "--from", source, "--harness", "devin", "--mcp", "none", "--yes"];
    run(process.execPath, [invoked, ...args]);
    expect(read(".gitignore").match(/BEGIN AI-DLC/g)).toHaveLength(1);
    expect(read(".gitignore")).toContain(`${engine}/`);
    expect(read("AGENTS.md")).toContain("# Project's own instructions\n");
    expect(read(".devin/rules/project-custom.md")).toBe("# The team's own Devin rule\n");
    expect(read(pointer)).toContain(`${engine}/active-memory/`);
    expect(read(pointer)).not.toContain(`${oldMemory}/`);
    expect(read(memory)).toBe(authored);
    expect(read(`${engine}/active-memory/project.md`)).toContain(authored);
    expect(existsSync(join(project, oldMemory, "project.md"))).toBe(false);
    expect(read(`${oldMemory}/team.md`)).toBe("The team left its own notes here.\n");
    expect(read(`${engine}/sessions/${question}`)).toBe(marker);
    expect(existsSync(join(project, oldSessions, question))).toBe(false);
    expect(read(`${engine}/clone-id`)).toBe("0123456789ab\nlegacy-host\n");
    expect(read(local)).toBe('{"repos":[]}\n');
    run("git", ["add", "-A"]);
    expect(run("git", ["ls-files"])).not.toMatch(/repos\.local\.json|(?:^|\/)\.aidlc-engine\/|\.aidlc-sessions\//m);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
}

test("the shared address validator accepts a single Windows checkout path", () => {
  const address = win32.join("C:\\", "Team Projects", "Lead checkout");
  expect(address).toBe("C:\\Team Projects\\Lead checkout");
  expect(isAddress(address)).toBe(true);
  expect(isAddress(`${address}\n--units`)).toBe(false);
  expect(isAddress(`'${address}'`)).toBe(false);
});
