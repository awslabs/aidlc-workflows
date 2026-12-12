// covers: function:registeredRepoDoctorChecks

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  collectDoctorReport,
  registeredRepoDoctorChecks,
} from "../../dist/claude/.claude/tools/aidlc-utility.ts";
import {
  cleanupTestProject,
  createTestProject,
  seedStateFile,
  seedWorkspaceShell,
} from "../harness/fixtures.ts";

const projects: string[] = [];

function projectWithRepos(repos: string[]): string {
  const project = createTestProject();
  projects.push(project);
  seedWorkspaceShell(project);
  seedStateFile(project, "state-mid-ideation.md");
  const registry = join(project, "aidlc", "spaces", "default", "intents", "intents.json");
  const rows = JSON.parse(readFileSync(registry, "utf-8")) as Array<Record<string, unknown>>;
  writeFileSync(registry, `${JSON.stringify(rows.map((row) => ({ ...row, repos })), null, 2)}\n`);
  return project;
}

function repoCheckout(project: string, name: string): void {
  mkdirSync(join(project, name, ".git"), { recursive: true });
}

afterEach(() => {
  for (const project of projects.splice(0)) cleanupTestProject(project);
});

describe("registeredRepoDoctorChecks", () => {
  test("names a registered repo that has no folder in the workspace", () => {
    const rows = registeredRepoDoctorChecks(projectWithRepos(["api"]));
    expect(rows).toHaveLength(1);
    expect(rows[0].pass).toBe(false);
    expect(rows[0].severity).toBe("warn");
    expect(rows[0].label).toContain('Registered repo "api" has no folder in the workspace');
    expect(rows[0].label).toContain("analyse the whole workspace under its name");
    expect(rows[0].fix).toContain('restore or clone "api" into the workspace folder');
    expect(rows[0].fix).toContain("engine intent remove-repo api");
  });

  test("a registered repo repos.json puts elsewhere is said where repos.json puts it, and the clone is add-repo's", () => {
    const project = projectWithRepos(["web"]);
    writeFileSync(join(project, "repos.json"), `${JSON.stringify({ repos: [{ name: "web", url: "git@example.test:acme/web.git", path: "../web-elsewhere" }] })}\n`);
    const rows = registeredRepoDoctorChecks(project);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toContain('Registered repo "web" has no folder at ../web-elsewhere, where repos.json puts it');
    expect(rows[0].fix).not.toContain("into the workspace folder");
    expect(rows[0].fix).toContain("engine intent add-repo web");
    expect(rows[0].fix).toContain("engine intent remove-repo web");
  });

  // An absolute path whose parent folder is not on this computer is another
  // computer's place: nothing is cloned there, so the fix does not say to.
  test("a registered repo repos.json puts at another computer's place: the fix gives the path, never a clone there", () => {
    const project = projectWithRepos(["web"]);
    const place = `/aidlc-other-computer-${basename(project)}/src/web`;
    writeFileSync(join(project, "repos.json"), `${JSON.stringify({ repos: [{ name: "web", url: "git@example.test:acme/web.git", path: place }] })}\n`);
    const rows = registeredRepoDoctorChecks(project);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toContain(`Registered repo "web" has no folder at ${place}, where repos.json puts it`);
    expect(rows[0].fix).toStartWith("give its path in aidlc/repos.local.json; if this work no longer covers it, ");
    expect(rows[0].fix).not.toContain("clone it there");
    expect(rows[0].fix).toContain("engine intent remove-repo web");
  });

  // AI-DLC clones no repo from repos.json into a folder whose name starts with
  // a dot, so the fix does not say to.
  test("a registered repo repos.json puts in a folder whose name starts with a dot: the fix gives the path, never a clone there", () => {
    const project = projectWithRepos(["web"]);
    writeFileSync(join(project, "repos.json"), `${JSON.stringify({ repos: [{ name: "web", url: "git@example.test:acme/web.git", path: ".claude/web" }] })}\n`);
    const rows = registeredRepoDoctorChecks(project);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toContain('Registered repo "web" has no folder at .claude/web, where repos.json puts it');
    expect(rows[0].fix).toStartWith("give its path in aidlc/repos.local.json; if this work no longer covers it, ");
    expect(rows[0].fix).not.toContain("clone it there");
  });

  test("a registered repo repos.json names with a leading dot and no path: the fix gives the path, never a clone into the workspace", () => {
    const project = projectWithRepos([".github"]);
    writeFileSync(join(project, "repos.json"), `${JSON.stringify({ repos: [{ name: ".github", url: "git@example.test:acme/.github.git" }] })}\n`);
    const rows = registeredRepoDoctorChecks(project);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toContain('Registered repo ".github" has no folder in the workspace');
    expect(rows[0].fix).toStartWith("give its path in aidlc/repos.local.json; if this work no longer covers it, ");
    expect(rows[0].fix).not.toContain("clone");
  });

  test("says nothing for a folder that is there without .git: Reverse Engineering reads that folder", () => {
    const project = projectWithRepos(["api"]);
    mkdirSync(join(project, "api"));
    expect(registeredRepoDoctorChecks(project)).toEqual([]);
  });

  test("says nothing once the repo is a checkout there", () => {
    const project = projectWithRepos(["api"]);
    repoCheckout(project, "api");
    expect(registeredRepoDoctorChecks(project)).toEqual([]);
  });

  test("says nothing for an intent that records no repos", () => {
    expect(registeredRepoDoctorChecks(projectWithRepos([]))).toEqual([]);
  });

  test("the doctor report carries the row, as a warning that does not fail the run", async () => {
    const project = projectWithRepos(["api"]);
    const report = await collectDoctorReport(project);
    const row = report.checks.find((candidate) =>
      candidate.label.startsWith('Registered repo "api" has no folder in the workspace'));
    expect(row).toBeDefined();
    expect(row?.pass).toBe(false);
    expect(row?.severity).toBe("warn");
    expect(report.checks.some((candidate) => candidate.pass === false && candidate.severity === undefined &&
      candidate.label.startsWith("Registered repo"))).toBe(false);
  });
});
