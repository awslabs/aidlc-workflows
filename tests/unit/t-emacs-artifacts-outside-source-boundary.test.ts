// covers: function:workspaceSourceFingerprint
//
// Emacs leaves two files beside a source file while its buffer has unsaved
// edits: the auto-save copy `#name#` and the lock `.#name`. Neither is source,
// and both go away once the buffer is saved, so opening a file in Emacs between
// plan approval and completion must not move the fingerprint (vim's swap files
// and `~` backups are already left out, t345). The lock is usually a symlink and
// symlinks stay bound by design, so only a regular-file lock is left out.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  _legacyWorkspaceSourceFingerprintForTests,
  workspaceSourceFingerprint,
} from "../../core/tools/aidlc-lib.ts";
import { cleanupTestProject, createTestProject } from "../harness/fixtures.ts";

const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
});

function sourceProject(withGit: boolean): string {
  const project = createTestProject();
  created.push(project);
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "main.ts"), "export const main = 1;\n");
  if (withGit) {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
    const git = (args: string[]) =>
      spawnSync("git", ["-C", project, ...args], { env, encoding: "utf-8" });
    git(["init"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "t"]);
    git(["add", "-A"]);
    git(["commit", "-m", "init"]);
  }
  return project;
}

const fp = (project: string): string | null =>
  workspaceSourceFingerprint(project);

describe("Emacs auto-save and lock files stay outside the source boundary", () => {
  for (const withGit of [false, true]) {
    const mode = withGit ? "git" : "filesystem";

    test(`${mode}: auto-save and regular-file lock do not move the fingerprint`, () => {
      const project = sourceProject(withGit);
      const base = fp(project);
      expect(base).not.toBeNull();

      writeFileSync(join(project, "src", "#main.ts#"), "export const main = 2;\n");
      writeFileSync(join(project, "#notes.md#"), "draft\n");
      writeFileSync(join(project, "src", ".#main.ts"), "user@host.1234:1700000000");

      expect(fp(project)).toBe(base);
    });

    test(`${mode}: names that only look like Emacs files are still source`, () => {
      for (const name of ["#readme", "notes#", "a#b#", "#", "##", ".#"]) {
        const project = sourceProject(withGit);
        const base = fp(project);
        writeFileSync(join(project, "src", name), "x");
        expect(fp(project)).not.toBe(base);
      }
    });
  }

  test("a #name# directory is still walked", () => {
    const project = sourceProject(false);
    const base = fp(project);
    mkdirSync(join(project, "#dir#"));
    writeFileSync(join(project, "#dir#", "f.ts"), "export const f = 1;\n");
    expect(fp(project)).not.toBe(base);
  });

  test("a symlink lock stays bound like every other link", () => {
    const project = sourceProject(false);
    const base = fp(project);
    symlinkSync("user@host.1234:1700000000", join(project, "src", ".#main.ts"));
    expect(fp(project)).not.toBe(base);
  });

  test("evidence recorded before this change stays comparable", () => {
    // The earlier walk bound the auto-save copy, so today's fingerprint keeps a
    // legacy alias that matches what that walk recorded.
    const project = sourceProject(false);
    writeFileSync(join(project, "src", "#main.ts#"), "export const main = 2;\n");
    const today = fp(project) as string;
    const legacy = _legacyWorkspaceSourceFingerprintForTests(today);
    expect(legacy).not.toBeNull();
    expect(legacy).not.toBe(today);
  });
});
