// covers: function:hostToolPath
//
// A host tool installs things for itself inside a directory AI-DLC manages:
// opencode, at its first start, writes .opencode/package.json and .gitignore
// and installs its plugin dependencies under .opencode/node_modules, whose
// .bin entries are links. A copied project's config reads the project's own
// files as its source, so those used to stop every config command ("links and
// special files are not valid projection content"), and without a link they
// were taken over as AI-DLC's own files. config now leaves them where they are,
// never owns them, and never removes them. Any other link still stops config
// (t304), since a rule read through one would be left out of the plan.
//
// A file of the person's own in such a directory is theirs the same way: a git
// worktree there (Claude Code keeps its worktrees in .claude/worktrees/, and
// AI-DLC its Unit worktrees in .aidlc/worktrees/), or a command or workflow
// file they wrote. A config line that only records an answer, run on a copied
// tree before setup, records none of such a worktree; a command or workflow of
// theirs it can record, and setup and update keep it, as they keep what a
// record of that kind names. What the person keeps is pinned apart from what
// such a line records.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { frameworkFilesDoctorCheck } from "../../core/tools/aidlc-config-diagnostics.ts";
import { hostToolPath, sha256File } from "../../core/tools/aidlc-distribution.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { NATIVE_STARTUP_TIMEOUT_MS } from "../harness/test-budget.ts";

const BUN = process.execPath;
const DIST = join(REPO_ROOT, "dist");
// Links need a privilege on Windows; there the regular-file half still runs.
const LINKS = process.platform !== "win32";

const created: string[] = [];
afterAll(() => {
  for (const path of created) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  created.push(path);
  return path;
}

function cleanEnv(machine: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith("AIDLC_") || name.startsWith("CLAUDE_") || name.startsWith("KIRO_")) delete env[name];
  }
  return { ...env, AIDLC_INSTALL_ROOT: join(machine, "share", "aidlc"), AIDLC_BIN_DIR: join(machine, "bin") };
}

// A copied opencode project with open work, after opencode has started once.
function startedOpencodeProject(): { project: string; machine: string } {
  const project = temp("aidlc-host-tool-project-");
  cpSync(join(DIST, "opencode"), project, { recursive: true });
  mkdirSync(join(project, ".git"));
  const intents = join(project, "aidlc", "spaces", "default", "intents");
  mkdirSync(join(intents, "261004-open-work"), { recursive: true });
  writeFileSync(join(intents, "intents.json"), `${JSON.stringify([{
    uuid: "deadbeef-0000-4000-8000-000000001765",
    slug: "open-work",
    dirName: "261004-open-work",
    scope: "feature",
    status: "in-flight",
  }], null, 2)}\n`);
  writeFileSync(
    join(intents, "261004-open-work", "aidlc-state.md"),
    "# AI-DLC State Tracking\n\n## Current Status\n- **Status**: Running\n",
  );
  const tool = join(project, ".opencode");
  writeFileSync(join(tool, "package.json"), `${JSON.stringify({ dependencies: { "@opencode-ai/plugin": "1.18.34" } })}\n`);
  writeFileSync(join(tool, ".gitignore"), "node_modules\npackage.json\nbun.lock\n");
  mkdirSync(join(tool, "node_modules", "msgpackr", "bin"), { recursive: true });
  mkdirSync(join(tool, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(tool, "node_modules", "msgpackr", "bin", "download.js"), "console.log('prebuilds');\n");
  if (LINKS) {
    symlinkSync("../msgpackr/bin/download.js", join(tool, "node_modules", ".bin", "download-msgpackr-prebuilds"));
  }
  return { project, machine: temp("aidlc-host-tool-machine-") };
}

function config(project: string, machine: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(BUN, [join(project, ".aidlc", "tools", "aidlc.ts"), "config", ...args], {
    cwd: project,
    env: { ...cleanEnv(machine), ...extraEnv },
    encoding: "utf-8",
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}`, stdout: result.stdout ?? "" };
}

function owned(project: string): string[] {
  const manifest = JSON.parse(
    readFileSync(join(project, ".aidlc", "tools", "data", "aidlc-manifest.json"), "utf-8"),
  ) as { files: Record<string, string> };
  return Object.keys(manifest.files);
}

describe("config leaves what a host tool installed for itself alone", () => {
  test("a model change in a copied opencode project opencode has started in is done", () => {
    const { project, machine } = startedOpencodeProject();
    const packageBefore = readFileSync(join(project, ".opencode", "package.json"), "utf-8");
    const result = config(project, machine, ["models", "--agent", "developer", "--effort", "high", "--project", "--yes"]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("not valid projection content");
    expect(result.stdout).toContain("Recorded developer effort high in aidlc.settings.json.");
    expect(readFileSync(join(project, ".opencode", "agents", "aidlc-developer-agent.md"), "utf-8")).toContain("variant: high");
    expect(owned(project).filter(hostToolPath)).toEqual([]);
    expect(readFileSync(join(project, ".opencode", "package.json"), "utf-8")).toBe(packageBefore);
    if (LINKS) {
      expect(lstatSync(join(project, ".opencode", "node_modules", ".bin", "download-msgpackr-prebuilds")).isSymbolicLink()).toBe(true);
    }
  });

  test("files an earlier config took over from opencode are never removed or reported as changed", () => {
    const { project, machine } = startedOpencodeProject();
    expect(config(project, machine, ["models", "--agent", "developer", "--effort", "high", "--project", "--yes"]).status).toBe(0);
    // As an earlier release wrote it: opencode's files recorded as owned.
    const manifestPath = join(project, ".aidlc", "tools", "data", "aidlc-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as { files: Record<string, string> };
    for (const rel of [".opencode/package.json", ".opencode/.gitignore", ".opencode/node_modules/msgpackr/bin/download.js"]) {
      manifest.files[rel] = sha256File(join(project, rel));
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    // opencode then updates its own dependency list.
    writeFileSync(join(project, ".opencode", "package.json"), `${JSON.stringify({ dependencies: { "@opencode-ai/plugin": "1.18.40" } })}\n`);
    const result = config(project, machine, ["models", "--agent", "developer", "--effort", "max", "--project", "--yes"]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain("conflict");
    expect(readFileSync(join(project, ".opencode", "package.json"), "utf-8")).toContain("1.18.40");
    expect(readFileSync(join(project, ".opencode", ".gitignore"), "utf-8")).toContain("node_modules");
    expect(owned(project).filter(hostToolPath)).toEqual([]);
  });

  test.skipIf(!LINKS)("a linked rule file still stops config, names the step, and leaves no copy behind", () => {
    const { project, machine } = startedOpencodeProject();
    const team = join(project, "aidlc", "spaces", "default", "memory", "team.md");
    const shared = join(temp("aidlc-host-tool-shared-"), "team.md");
    writeFileSync(shared, readFileSync(team, "utf-8"));
    rmSync(team);
    symlinkSync(shared, team);
    const scratch = temp("aidlc-host-tool-tmp-");
    const args = ["models", "--agent", "developer", "--effort", "high", "--project", "--yes"];
    const result = config(project, machine, args, { TMPDIR: scratch });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("error: aidlc/spaces/default/memory/team.md is a link");
    expect(result.output).toContain(
      "fix: put the file itself at aidlc/spaces/default/memory/team.md, then run " +
        `\`${withCopyLaunchOptions("bun .aidlc/tools/aidlc.ts config models --agent developer --effort high --project --yes")}\` again`,
    );
    expect(result.output).not.toContain(scratch);
    expect(readdirSync(scratch).filter((name) => name.startsWith("aidlc-config-copy-source-"))).toEqual([]);
    rmSync(team);
    writeFileSync(team, readFileSync(shared, "utf-8"));
    expect(config(project, machine, args, { TMPDIR: scratch }).status).toBe(0);
  });

  test.skipIf(!LINKS || process.getuid?.() === 0)("a copy that fails partway leaves no copy behind", () => {
    const { project, machine } = startedOpencodeProject();
    // A file config reads only while it copies the project's own files.
    const unreadable = join(project, ".aidlc", "knowledge", "aidlc-architect-agent", "adr-template.md");
    chmodSync(unreadable, 0o000);
    try {
      const scratch = temp("aidlc-host-tool-tmp-");
      const result = config(project, machine, ["models", "--agent", "developer", "--effort", "high", "--project", "--yes"], {
        TMPDIR: scratch,
      });
      expect(result.status).not.toBe(0);
      expect(result.output).toContain(
        "error: AI-DLC isn't allowed to read .aidlc/knowledge/aidlc-architect-agent/adr-template.md",
      );
      expect(result.output).toContain(
        "fix: make .aidlc/knowledge/aidlc-architect-agent/adr-template.md readable, then run " +
          `\`${withCopyLaunchOptions("bun .aidlc/tools/aidlc.ts config models --agent developer --effort high --project --yes")}\` again`,
      );
      expect(result.output).not.toContain(scratch);
      expect(readdirSync(scratch).filter((name) => name.startsWith("aidlc-config-copy-source-"))).toEqual([]);
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  test("no release ships a file the host-tool rule leaves out", () => {
    // The rule must never hide AI-DLC's own files: every shipped file in every
    // harness tree's managed directories is outside it.
    const harnesses = readdirSync(DIST).filter((name) => lstatSync(join(DIST, name)).isDirectory()).sort();
    expect(harnesses).toContain("opencode");
    for (const harness of harnesses) {
      const root = join(DIST, harness);
      const files: string[] = [];
      const visit = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
          const path = join(dir, entry);
          if (lstatSync(path).isDirectory()) visit(path);
          else files.push(relative(root, path).replaceAll("\\", "/"));
        }
      };
      visit(root);
      expect(files.length).toBeGreaterThan(0);
      expect(files.filter(hostToolPath), harness).toEqual([]);
    }
    expect(hostToolPath(".gitignore")).toBe(false);
    expect(hostToolPath(".opencode/.gitignore")).toBe(true);
    expect(hostToolPath(".opencode/node_modules/.bin/x")).toBe(true);
    expect(hostToolPath(".opencode/agents/aidlc-developer-agent.md")).toBe(false);
  });
});

// git in a test's own repository, with an identity of its own and none of the
// caller's repository variables.
function gitIn(dir: string, args: string[]): void {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[name];
  const result = spawnSync("git", ["-c", "user.name=tests", "-c", "user.email=tests@example.invalid", ...args], {
    cwd: dir,
    env,
    encoding: "utf-8",
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

// Every file under a folder with its bytes, a link as its target, so a
// checkout compares whole, its .git file included.
function contents(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      const rel = relative(root, path).replaceAll("\\", "/");
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) files[rel] = `link:${readlinkSync(path)}`;
      else if (stat.isDirectory()) visit(path);
      else files[rel] = readFileSync(path).toString("base64");
    }
  };
  visit(root);
  return files;
}

// A repository with the person's src/app.txt, a git worktree of it inside a
// folder AI-DLC manages, holding an untracked notes.txt and a package
// manager's files, and AI-DLC's tree copied in. `committed`: the copy is
// committed before the worktree is made, so the worktree holds a copy too.
function copiedBesideWorktree(harness: string, tree: string, committed: boolean) {
  const project = temp("aidlc-person-checkout-project-");
  gitIn(project, ["init", "-q"]);
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src", "app.txt"), "app\n");
  if (committed) cpSync(join(DIST, harness), project, { recursive: true });
  gitIn(project, ["add", "-A"]);
  gitIn(project, ["commit", "-qm", "start"]);
  gitIn(project, ["worktree", "add", "-q", tree]);
  const worktree = join(project, tree);
  writeFileSync(join(worktree, "notes.txt"), "mine\n");
  mkdirSync(join(worktree, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(worktree, "node_modules", "dep", "index.js"), "x\n");
  if (!committed) cpSync(join(DIST, harness), project, { recursive: true });
  return { project, machine: temp("aidlc-person-checkout-machine-"), worktree, before: contents(worktree) };
}

function run(project: string, machine: string, harnessDir: string, args: string[]) {
  const result = spawnSync(BUN, [join(project, harnessDir, "tools", "aidlc.ts"), "config", ...args], {
    cwd: project,
    env: cleanEnv(machine),
    encoding: "utf-8",
  });
  return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// The setup line a copied tree's guide gives, with its own tree as the source.
function setup(project: string, machine: string, harness: string, harnessDir: string) {
  return run(project, machine, harnessDir, ["--from", join(DIST, harness), "--harness", harness, "--yes"]);
}

function recordOf(project: string, harnessDir: string): { files: Record<string, string>; shippedOnly?: true } {
  return JSON.parse(readFileSync(join(project, harnessDir, "tools", "data", "aidlc-manifest.json"), "utf-8"));
}

function recordedUnder(project: string, harnessDir: string, tree: string): string[] {
  return Object.keys(recordOf(project, harnessDir).files).filter((rel) => rel.startsWith(`${tree}/`));
}

// The record such a line wrote on a copied tree before setup, as 2.11.5 left
// it (measured: 391 paths, the worktree's .git, notes.txt and src/app.txt
// among them, no shipped-only mark): this release's own record of that line,
// plus every file of the worktree a package manager did not write, at its
// bytes.
function recordTakingWorktree(project: string, harnessDir: string, tree: string): void {
  const path = join(project, harnessDir, "tools", "data", "aidlc-manifest.json");
  const record = JSON.parse(readFileSync(path, "utf-8")) as { files: Record<string, string>; shippedOnly?: true };
  for (const rel of Object.keys(contents(join(project, tree)))) {
    const file = `${tree}/${rel}`;
    if (!hostToolPath(file)) record.files[file] = sha256File(join(project, file));
  }
  delete record.shippedOnly;
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
}

const MODEL = ["models", "--agent", "developer", "--effort", "high", "--project", "--yes"];
const MCP = ["project", "--harness", "claude", "--mcp", "defaults", "--yes"];
const CLAUDE_TREE = ".claude/worktrees/example";
const UNIT_TREE = ".aidlc/worktrees/bolt";
const KINDS = [
  { committed: false, kind: "of the person's code" },
  { committed: true, kind: "of a commit holding AI-DLC's copy" },
];

describe("config leaves the person's own files in a folder it manages alone", () => {
  for (const { committed, kind } of KINDS) {
    test(`a model change on a copied tree, then setup, leaves a Claude Code worktree ${kind} whole`, () => {
      const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, committed);
      expect(run(project, machine, ".claude", MODEL).status).toBe(0);
      const done = setup(project, machine, "claude", ".claude");
      expect(done.status, done.output).toBe(0);
      expect(done.output).not.toContain(CLAUDE_TREE);
      expect(contents(worktree)).toEqual(before);
    }, NATIVE_STARTUP_TIMEOUT_MS);

    test(`setup over a record that took in a worktree ${kind} leaves it whole and lists none of it`, () => {
      const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, committed);
      expect(run(project, machine, ".claude", MODEL).status).toBe(0);
      recordTakingWorktree(project, ".claude", CLAUDE_TREE);
      const done = setup(project, machine, "claude", ".claude");
      expect(done.status, done.output).toBe(0);
      expect(done.output).not.toContain(CLAUDE_TREE);
      expect(contents(worktree)).toEqual(before);
    }, NATIVE_STARTUP_TIMEOUT_MS);

    test(`setup over such a record, after the person changed a file in the worktree ${kind}, goes ahead and keeps the change`, () => {
      const { project, machine, worktree } = copiedBesideWorktree("claude", CLAUDE_TREE, committed);
      expect(run(project, machine, ".claude", MODEL).status).toBe(0);
      recordTakingWorktree(project, ".claude", CLAUDE_TREE);
      appendFileSync(join(worktree, "src", "app.txt"), "changed in the worktree\n");
      const changed = contents(worktree);
      const done = setup(project, machine, "claude", ".claude");
      expect(done.status, done.output).toBe(0);
      expect(done.output).not.toContain(CLAUDE_TREE);
      expect(contents(worktree)).toEqual(changed);
    }, NATIVE_STARTUP_TIMEOUT_MS);

    test(`a model change over such a record leaves the worktree ${kind} whole`, () => {
      const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, committed);
      expect(run(project, machine, ".claude", MODEL).status).toBe(0);
      recordTakingWorktree(project, ".claude", CLAUDE_TREE);
      const again = run(project, machine, ".claude", ["models", "--agent", "developer", "--effort", "max", "--project", "--yes"]);
      expect(again.status, again.output).toBe(0);
      expect(again.output).not.toContain(CLAUDE_TREE);
      expect(contents(worktree)).toEqual(before);
    }, NATIVE_STARTUP_TIMEOUT_MS);

    test(`on opencode, a model change, then setup, leaves a Unit worktree ${kind} under .aidlc/worktrees whole`, () => {
      const { project, machine, worktree, before } = copiedBesideWorktree("opencode", UNIT_TREE, committed);
      expect(run(project, machine, ".aidlc", MODEL).status).toBe(0);
      const done = setup(project, machine, "opencode", ".aidlc");
      expect(done.status, done.output).toBe(0);
      expect(done.output).not.toContain(UNIT_TREE);
      expect(contents(worktree)).toEqual(before);
    }, NATIVE_STARTUP_TIMEOUT_MS);
  }

  test("setup with --force over a record that took in a worktree keeps the file the person changed there", () => {
    const { project, machine, worktree } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    recordTakingWorktree(project, ".claude", CLAUDE_TREE);
    appendFileSync(join(worktree, "src", "app.txt"), "changed in the worktree\n");
    const changed = contents(worktree);
    const done = run(project, machine, ".claude", ["--from", join(DIST, "claude"), "--harness", "claude", "--force", "--yes"]);
    expect(done.status, done.output).toBe(0);
    expect(done.output).not.toContain(CLAUDE_TREE);
    expect(contents(worktree)).toEqual(changed);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("doctor over a record that took in a worktree does not name the file the person changed there as AI-DLC's", () => {
    const { project, machine, worktree } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    recordTakingWorktree(project, ".claude", CLAUDE_TREE);
    appendFileSync(join(worktree, "src", "app.txt"), "changed in the worktree\n");
    expect(frameworkFilesDoctorCheck(project, ".claude")).toEqual({
      pass: true,
      label: "AI-DLC files: not checked, no record of what AI-DLC wrote",
    });
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test.skipIf(!LINKS)("the guide's MCP line on a copied tree goes ahead beside a worktree that holds a link", () => {
    const { project, machine, worktree } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    symlinkSync("notes.txt", join(worktree, "AGENTS.md"));
    const before = contents(worktree);
    const first = run(project, machine, ".claude", MCP);
    expect(first.status, first.output).toBe(0);
    expect(first.output).not.toContain(CLAUDE_TREE);
    expect(contents(worktree)).toEqual(before);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("the guide's line that turns the shipped MCP servers on, run before setup, then setup, leaves a worktree whole", () => {
    const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    const first = run(project, machine, ".claude", MCP);
    expect(first.status, first.output).toBe(0);
    const done = setup(project, machine, "claude", ".claude");
    expect(done.status, done.output).toBe(0);
    expect(done.output).not.toContain(CLAUDE_TREE);
    expect(contents(worktree)).toEqual(before);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  // A file the person wrote in a managed folder before the copy, committed or
  // never committed (where no git restore brings it back).
  const OWN_FILES = [
    { harness: "claude", harnessDir: ".claude", file: ".claude/commands/deploy.md", what: "a Claude Code command" },
    { harness: "copilot", harnessDir: ".aidlc", file: ".github/workflows/ci.yml", what: "a GitHub workflow beside Copilot" },
  ];
  for (const { harness, harnessDir, file, what } of OWN_FILES) {
    for (const committed of [true, false]) {
      test(`${what} of the person's own, ${committed ? "committed" : "never committed"}, is kept by a model change and then setup`, () => {
        const project = temp("aidlc-person-file-project-");
        const machine = temp("aidlc-person-file-machine-");
        gitIn(project, ["init", "-q"]);
        mkdirSync(join(project, file, ".."), { recursive: true });
        writeFileSync(join(project, file), "the person's own\n");
        if (committed) {
          gitIn(project, ["add", "-A"]);
          gitIn(project, ["commit", "-qm", "start"]);
        }
        cpSync(join(DIST, harness), project, { recursive: true });
        expect(run(project, machine, harnessDir, MODEL).status).toBe(0);
        const done = setup(project, machine, harness, harnessDir);
        expect(done.status, done.output).toBe(0);
        expect(done.output).not.toContain(file);
        expect(existsSync(join(project, file))).toBe(true);
        expect(readFileSync(join(project, file), "utf-8")).toBe("the person's own\n");
      }, NATIVE_STARTUP_TIMEOUT_MS);
    }
  }

  // What a record-only line records, apart from what the person keeps.
  for (const { committed, kind } of KINDS) {
    test(`a model change on a copied tree records none of a Claude Code worktree ${kind}`, () => {
      const { project, machine } = copiedBesideWorktree("claude", CLAUDE_TREE, committed);
      expect(run(project, machine, ".claude", MODEL).status).toBe(0);
      expect(recordedUnder(project, ".claude", CLAUDE_TREE)).toEqual([]);
    }, NATIVE_STARTUP_TIMEOUT_MS);
  }

  test("the guide's MCP line on a copied tree records none of a worktree", () => {
    const { project, machine } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    expect(run(project, machine, ".claude", MCP).status).toBe(0);
    expect(recordedUnder(project, ".claude", CLAUDE_TREE)).toEqual([]);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("on opencode, a model change on a copied tree records none of a Unit worktree", () => {
    const { project, machine } = copiedBesideWorktree("opencode", UNIT_TREE, false);
    expect(run(project, machine, ".aidlc", MODEL).status).toBe(0);
    expect(recordedUnder(project, ".aidlc", UNIT_TREE)).toEqual([]);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("a model change over a record that took in a worktree takes its files out of the record", () => {
    const { project, machine } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    recordTakingWorktree(project, ".claude", CLAUDE_TREE);
    expect(run(project, machine, ".claude", ["models", "--agent", "developer", "--effort", "max", "--project", "--yes"]).status).toBe(0);
    expect(recordedUnder(project, ".claude", CLAUDE_TREE)).toEqual([]);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  // What must not change.
  test("a file AI-DLC shipped and no longer ships is still removed and listed after setup recorded it", () => {
    const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    expect(setup(project, machine, "claude", ".claude").status).toBe(0);
    const retired = ".claude/aidlc-common/protocols/aidlc-retired-protocol.md";
    writeFileSync(join(project, retired), "# A protocol an earlier release shipped\n");
    const path = join(project, ".claude", "tools", "data", "aidlc-manifest.json");
    const record = recordOf(project, ".claude");
    record.files[retired] = sha256File(join(project, retired));
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    const version = JSON.parse(
      readFileSync(join(DIST, "claude", ".claude", "tools", "data", "aidlc-stamp.json"), "utf-8"),
    ).frameworkVersion;
    const done = setup(project, machine, "claude", ".claude");
    expect(done.status, done.output).toBe(0);
    expect(done.output).toContain(`Removed 1 file that is no longer part of AI-DLC ${version}:\n  ${retired}\n`);
    expect(existsSync(join(project, retired))).toBe(false);
    expect(contents(worktree)).toEqual(before);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  // A record as 2.10.0's own setup wrote it (run from its tag: the release's
  // files, frameworkVersion 2.10.0, no shipped-only mark, which came after it,
  // in 2.10.1-preview.20261003.2) names what that release shipped, so what this
  // release dropped is removed: a Kiro IDE hook card would otherwise keep
  // running. So is one a record from the preview just before the mark names.
  const RETIRED_BY_RELEASE = [
    { harness: "claude", harnessDir: ".claude", file: ".claude/aidlc-common/protocols/aidlc-retired-protocol.md", version: "2.10.0" },
    { harness: "kiro-ide", harnessDir: ".kiro", file: ".kiro/hooks/aidlc-write-audit-log.json", version: "2.10.0" },
    {
      harness: "claude",
      harnessDir: ".claude",
      file: ".claude/aidlc-common/protocols/aidlc-retired-protocol.md",
      version: "2.10.1-preview.20261003.1",
    },
  ];
  for (const { harness, harnessDir, file, version: written } of RETIRED_BY_RELEASE) {
    test(`a record as ${written} left it still has ${file}, no longer shipped, removed and listed`, () => {
      const project = temp("aidlc-person-checkout-project-");
      const machine = temp("aidlc-person-checkout-machine-");
      cpSync(join(DIST, harness), project, { recursive: true });
      expect(setup(project, machine, harness, harnessDir).status).toBe(0);
      writeFileSync(join(project, file), "{\"enabled\": true}\n");
      const path = join(project, harnessDir, "tools", "data", "aidlc-manifest.json");
      const record = recordOf(project, harnessDir) as { files: Record<string, string>; shippedOnly?: true; frameworkVersion?: string };
      record.files[file] = sha256File(join(project, file));
      record.frameworkVersion = written;
      delete record.shippedOnly;
      writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
      const version = JSON.parse(
        readFileSync(join(DIST, harness, harnessDir, "tools", "data", "aidlc-stamp.json"), "utf-8"),
      ).frameworkVersion;
      const done = setup(project, machine, harness, harnessDir);
      expect(done.status, done.output).toBe(0);
      expect(done.output).toContain(`Removed 1 file that is no longer part of AI-DLC ${version}:\n  ${file}\n`);
      expect(existsSync(join(project, file))).toBe(false);
    }, NATIVE_STARTUP_TIMEOUT_MS);
  }

  test("a record the first preview that writes the mark wrote from the project's own files keeps the person's command at setup", () => {
    const project = temp("aidlc-person-file-project-");
    const machine = temp("aidlc-person-file-machine-");
    const file = ".claude/commands/deploy.md";
    gitIn(project, ["init", "-q"]);
    mkdirSync(join(project, ".claude", "commands"), { recursive: true });
    writeFileSync(join(project, file), "the person's own\n");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    const path = join(project, ".claude", "tools", "data", "aidlc-manifest.json");
    const record = recordOf(project, ".claude") as { files: Record<string, string>; frameworkVersion?: string };
    record.files[file] = sha256File(join(project, file));
    record.frameworkVersion = "2.10.1-preview.20261003.2";
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    const done = setup(project, machine, "claude", ".claude");
    expect(done.status, done.output).toBe(0);
    expect(done.output).not.toContain(file);
    expect(readFileSync(join(project, file), "utf-8")).toBe("the person's own\n");
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("a model change over a record as 2.10.0 left it, with a worktree's files in it, leaves the worktree whole", () => {
    const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    recordTakingWorktree(project, ".claude", CLAUDE_TREE);
    const path = join(project, ".claude", "tools", "data", "aidlc-manifest.json");
    const record = recordOf(project, ".claude") as { files: Record<string, string>; frameworkVersion?: string };
    record.frameworkVersion = "2.10.0";
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    const again = run(project, machine, ".claude", ["models", "--agent", "developer", "--effort", "max", "--project", "--yes"]);
    expect(again.status, again.output).toBe(0);
    expect(again.output).not.toContain(CLAUDE_TREE);
    expect(contents(worktree)).toEqual(before);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("with no record, a clone the release writes into is still AI-DLC's to record and keep", () => {
    const project = temp("aidlc-person-checkout-project-");
    const machine = temp("aidlc-person-checkout-machine-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    gitIn(join(project, ".claude", "skills"), ["init", "-q"]);
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    expect(Object.keys(recordOf(project, ".claude").files)).toContain(".claude/skills/aidlc/SKILL.md");
    const done = setup(project, machine, "claude", ".claude");
    expect(done.status, done.output).toBe(0);
    expect(Object.keys(recordOf(project, ".claude").files)).toContain(".claude/skills/aidlc/SKILL.md");
    expect(existsSync(join(project, ".claude", "skills", "aidlc", "SKILL.md"))).toBe(true);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("a model change over a record setup wrote still reads a clone the record names files in", () => {
    const project = temp("aidlc-person-checkout-project-");
    const machine = temp("aidlc-person-checkout-machine-");
    cpSync(join(DIST, "claude"), project, { recursive: true });
    expect(setup(project, machine, "claude", ".claude").status).toBe(0);
    gitIn(join(project, ".claude", "skills"), ["init", "-q"]);
    const setUp = Object.keys(recordOf(project, ".claude").files).sort();
    expect(setUp).toContain(".claude/skills/aidlc/SKILL.md");
    expect(run(project, machine, ".claude", MODEL).status).toBe(0);
    expect(Object.keys(recordOf(project, ".claude").files).sort()).toEqual(setUp);
    expect(existsSync(join(project, ".claude", "skills", "aidlc", "SKILL.md"))).toBe(true);
  }, NATIVE_STARTUP_TIMEOUT_MS);

  test("setup first beside a worktree records none of it and lists nothing", () => {
    const { project, machine, worktree, before } = copiedBesideWorktree("claude", CLAUDE_TREE, false);
    const done = setup(project, machine, "claude", ".claude");
    expect(done.status, done.output).toBe(0);
    expect(done.output).not.toContain("Removed");
    expect(recordOf(project, ".claude").shippedOnly).toBe(true);
    expect(recordedUnder(project, ".claude", CLAUDE_TREE)).toEqual([]);
    expect(contents(worktree)).toEqual(before);
  }, NATIVE_STARTUP_TIMEOUT_MS);
});
