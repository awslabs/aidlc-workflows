// covers: subcommand:aidlc-swarm:check, subcommand:aidlc-swarm:finalize, subcommand:aidlc-worktree:merge, function:shapeSourceSnapshotIndex
//
// The source boundary leaves folders named build, coverage, dist, logs, target
// and tmp out of the code a Unit is reviewed on and lands with, as build
// output. A tracked file under such a folder (src/alpha/build/tool.ts) is the
// person's code, so a side-by-side Unit's change to it, deletion of it, or new
// file it added to Git there stops the check (and so finalize) and the landing
// instead of landing as nothing, and so does one it committed, which would
// otherwise land with no review having seen it: the line names the files, the registry entry
// in the Unit's worktree that keeps them and the command that leaves them out,
// and the worktree stays. Following either way goes on to a landing. Build
// output Git does not track, and a file only a line-ending rule makes look
// changed, stay out without a word.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, symlinkSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { boltSlugForUnit } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { droppedTrackedPathsMessage, sourceBoundaryDroppedTrackedPaths } from "../../dist/claude/.claude/tools/aidlc-swarm-source.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import {
  approvePlan, CHECK, cleanupCheckpointFixtures, fixture, fixtureWithSource, git, prepare, reviewRevisedSource,
  runCheckpointTool, swarm, wt, writeUnitSource,
} from "../harness/swarm-checkpoint.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
const subs: string[] = [];
afterEach(() => {
  cleanupCheckpointFixtures();
  for (const sub of subs.splice(0)) rmSync(sub, { recursive: true, force: true });
});

const TOOL = "src/alpha/build/tool.ts";
const ID = ["-c", "user.name=Worker", "-c", "user.email=worker@example.com"];

function project(more: (code: string) => void = () => {}): string {
  return fixtureWithSource((code) => {
    mkdirSync(join(code, "src", "alpha", "build"), { recursive: true });
    writeFileSync(join(code, TOOL), "export const tool = 1;\n");
    more(code);
  });
}

function started(pd: string): string {
  const prepared = prepare(pd);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  writeUnitSource(pd, "alpha", 2);
  return wt(pd);
}

function checked(pd: string): { code: number; detail?: string } {
  const run = swarm(pd, ["check", "alpha"]);
  return { code: run.code, detail: run.code === 0 ? undefined : JSON.parse(run.out).detail };
}

function reviewAndFinalize(pd: string, writes = ["src/alpha.ts"]): void {
  const check = swarm(pd, ["check", "alpha"]);
  expect(check.code, `${check.out}\n${check.err}`).toBe(0);
  reviewRevisedSource(pd, "alpha", writes);
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
}

const merge = (pd: string) => runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
  "merge", "--slug", boltSlugForUnit("alpha"), "--target", "main", "--strategy", "squash", "--project-dir", pd,
]);
const landedFiles = (pd: string) => git(pd, ["show", "--name-only", "--format=", "HEAD"]).split("\n").filter(Boolean).sort();

describe("a Unit that changes a tracked file under build/", () => {
  test("its check stops, names the file, the registry in its worktree and the way back, and leaves the edit", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");

    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`changes to tracked file ${TOOL} would not land`);
    expect(stopped.detail).toContain("the person's call, so ask them");
    expect(stopped.detail).toContain(
      `add the file to .aidlc-source-paths.json at the root of the Unit's worktree ${child}, with any entries ` +
        `already there, for example {"version":1,"paths":["${TOOL}"]}; it lands with the Unit, so list it in the ` +
        "Unit's source manifest, then run the check and the review again, then finalize",
    );
    expect(stopped.detail).toContain(`run git restore --staged --worktree -- ${TOOL} there`);
    expect(readFileSync(join(child, TOOL), "utf-8")).toBe("export const tool = 2;\n");
  });

  test("in a run nobody attends, the line stops there and names the file for the report, with no way on to take", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    const run = swarm(pd, ["check", "alpha"], { ...process.env, AIDLC_UNATTENDED: "1" });
    const detail = JSON.parse(run.out).detail as string;
    expect(detail).toContain("Only the person can say whether it is the project's code, and nobody attends this run: " +
      "stop here and name the file in your report.");
    expect(detail).not.toContain("so ask them");
    expect(detail).not.toContain("git restore");
    expect(detail).not.toContain(".aidlc-source-paths.json");
    expect(detail).toContain("The worktree is kept");
  });

  test.skipIf(process.platform === "win32")("a tracked link named dist the Unit points elsewhere stops the check, and the way back puts it back", () => {
    const pd = project((code) => {
      for (const version of ["v1", "v2"]) {
        mkdirSync(join(code, "src", "alpha", version), { recursive: true });
        writeFileSync(join(code, "src", "alpha", version, "a.ts"), `export const a = "${version}";\n`);
      }
      symlinkSync("v1", join(code, "src", "alpha", "dist"));
    });
    const child = started(pd);
    rmSync(join(child, "src", "alpha", "dist"));
    symlinkSync("v2", join(child, "src", "alpha", "dist"));
    const stopped = checked(pd);
    expect(stopped.detail).toContain("changes to tracked file src/alpha/dist would not land");
    expect(stopped.detail).toContain('for example {"version":1,"paths":["src/alpha/dist"]}');

    followWayBack(child, stopped.detail ?? "");
    expect(readlinkSync(join(child, "src", "alpha", "dist"))).toBe("v1");
    expect(checked(pd).code).toBe(0);
  });

  test("listing the file in the worktree's registry, as the line says, lands the change and not the output beside it", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    writeFileSync(join(child, "src/alpha/build/tool.js"), "exports.tool = 2;\n");
    expect(checked(pd).code).toBe(1);

    writeFileSync(join(child, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, paths: [TOOL] }));
    reviewAndFinalize(pd, ["src/alpha.ts", TOOL, ".aidlc-source-paths.json"]);
    const landed = merge(pd);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(landedFiles(pd)).toContain(TOOL);
    expect(readFileSync(join(pd, TOOL), "utf-8")).toBe("export const tool = 2;\n");
    expect(readFileSync(join(pd, ".aidlc-source-paths.json"), "utf-8")).toContain(TOOL);
    expect(existsSync(join(pd, "src/alpha/build/tool.js"))).toBe(false);
  });

  test("running the command the line gives goes on, and the edit stays out", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    expect(checked(pd).code).toBe(1);

    git(child, ["restore", "--staged", "--worktree", "--", TOOL]);
    reviewAndFinalize(pd);
    expect(merge(pd).code).toBe(0);
    expect(landedFiles(pd)).toEqual(["src/alpha.ts"]);
  });

  test("a deleted tracked file stops the check too", () => {
    const pd = project();
    const child = started(pd);
    rmSync(join(child, TOOL));
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`run git restore --staged --worktree -- ${TOOL} there`);
  });

  test("a path with a space is quoted in the command", () => {
    const spaced = "src/alpha/build/a b.ts";
    const pd = project((code) => writeFileSync(join(code, spaced), "export const ab = 1;\n"));
    const child = started(pd);
    writeFileSync(join(child, spaced), "export const ab = 2;\n");
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`run git restore --staged --worktree -- "${spaced}" there`);
  });
});

describe("a new file the Unit added to Git under build/", () => {
  test("stops the check, and git rm --cached lets it go on with the file kept on disk", () => {
    const pd = project();
    const child = started(pd);
    const added = "src/alpha/build/new.ts";
    writeFileSync(join(child, added), "export const fresh = 1;\n");
    git(child, ["add", "--", added]);

    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`changes to tracked file ${added} would not land`);
    expect(stopped.detail).toContain(`run git rm -q --cached --ignore-unmatch -- ${added} there`);

    git(child, ["rm", "-q", "--cached", "--", added]);
    expect(checked(pd).code).toBe(0);
    expect(readFileSync(join(child, added), "utf-8")).toBe("export const fresh = 1;\n");
  });

  test("added with git add -f past an ignore line stops the check too", () => {
    const pd = project((code) => writeFileSync(join(code, "src", "alpha", ".gitignore"), "build/out/\n"));
    const child = started(pd);
    const forced = "src/alpha/build/out/forced.ts";
    mkdirSync(join(child, "src", "alpha", "build", "out"), { recursive: true });
    writeFileSync(join(child, forced), "export const forced = 1;\n");
    git(child, ["add", "-f", "--", forced]);
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`run git rm -q --cached --ignore-unmatch -- ${forced} there`);
  });
});

describe("a change the Unit committed under build/", () => {
  test("a committed edit stops the check; putting it back and committing that goes on", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    git(child, [...ID, "commit", "-qm", "worker: tool", "--", TOOL]);

    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`changes to tracked file ${TOOL} would land without review`);
    const command = /run (git restore --source=[0-9a-f]{40} --staged --worktree -- \S+) there, then commit that/.exec(stopped.detail ?? "");
    expect(command, stopped.detail).not.toBeNull();

    git(child, (command as RegExpExecArray)[1].split(" ").slice(1));
    git(child, [...ID, "commit", "-qm", "worker: leave the tool out"]);
    reviewAndFinalize(pd);
    expect(merge(pd).code).toBe(0);
    expect(landedFiles(pd)).toEqual(["src/alpha.ts"]);
    expect(readFileSync(join(pd, TOOL), "utf-8")).toBe("export const tool = 1;\n");
  });

  test("a committed new file stops the check, and the registry in the worktree lands it reviewed", () => {
    const pd = project();
    const child = started(pd);
    const added = "src/alpha/build/new.ts";
    writeFileSync(join(child, added), "export const fresh = 1;\n");
    git(child, ["add", "--", added]);
    git(child, [...ID, "commit", "-qm", "worker: new"]);

    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`changes to tracked file ${added} would land without review`);
    expect(stopped.detail).toContain(`run git rm -q --cached --ignore-unmatch -- ${added} there, then commit that`);

    writeFileSync(join(child, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, paths: [added] }));
    reviewAndFinalize(pd, ["src/alpha.ts", added, ".aidlc-source-paths.json"]);
    expect(merge(pd).code).toBe(0);
    expect(landedFiles(pd)).toContain(added);
  });
});

describe("a way round the check", () => {
  test("a committed new file taken out of Git but not committed yet still says to commit that", () => {
    const pd = project();
    const child = started(pd);
    const added = "src/alpha/build/new.ts";
    writeFileSync(join(child, added), "export const fresh = 1;\n");
    git(child, ["add", "--", added]);
    git(child, [...ID, "commit", "-qm", "worker: new"]);
    git(child, ["rm", "-q", "--cached", "--", added]);

    const stopped = checked(pd);
    expect(stopped.detail).toContain(`run git rm -q --cached --ignore-unmatch -- ${added} there, then commit that`);
    expect(stopped.detail).not.toContain("off the Unit's source manifest");
    followWayBack(child, stopped.detail ?? "");
    git(child, [...ID, "commit", "-qm", "worker: leave the new file out"]);
    expect(checked(pd).code).toBe(0);
  });

  test("a committed edit put back but not committed still stops the check, and the landing never takes it", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    git(child, [...ID, "commit", "-qm", "worker: tool", "--", TOOL]);
    const first = checked(pd);
    const command = /run (git restore --source=[0-9a-f]{40} --staged --worktree -- \S+) there, then commit that/.exec(first.detail ?? "");
    expect(command, first.detail).not.toBeNull();

    git(child, (command as RegExpExecArray)[1].split(" ").slice(1));
    const again = checked(pd);
    expect(again.code).toBe(1);
    expect(again.detail).toContain(`changes to tracked file ${TOOL} would land without review`);
    expect(again.detail).toContain("then commit that");
  });

  test("a new file the manifest names but Git never had stops the check, and taking it off the manifest goes on", () => {
    const pd = project();
    const child = started(pd);
    const helper = "src/alpha/build/new-helper.ts";
    writeFileSync(join(child, helper), "export const helper = 1;\n");
    const manifest = join(codeGenerationRecordDir(child, "alpha"), "source-manifest.json");
    const claim = (writes: string[]) => writeFileSync(manifest, JSON.stringify({
      stage: "code-generation", unit: "alpha", version: 1, writes: writes.map((path) => ({ path })),
    }));
    claim(["src/alpha.ts", helper]);

    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`changes to file ${helper} would not land`);
    expect(stopped.detail).toContain(`take ${helper} off the Unit's source manifest`);

    claim(["src/alpha.ts"]);
    expect(checked(pd).code).toBe(0);

    // A folder entry claims the Unit's code, not the build output written into it.
    claim(["src/alpha.ts", "src/alpha/"]);
    expect(checked(pd).code).toBe(0);
  });

  test.skipIf(process.platform === "win32")("a chmod +x alone stops the check where Git keeps the mode, and not where it does not", () => {
    const pd = project();
    const child = started(pd);
    chmodSync(join(child, TOOL), 0o755);
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain(`run git restore --staged --worktree -- ${TOOL} there`);

    // As on Windows, where Git does not keep the executable bit.
    git(child, ["config", "core.fileMode", "false"]);
    expect(checked(pd).code).toBe(0);
  });
});

describe("a project that commits its dist/", () => {
  const FILES = Array.from({ length: 12 }, (_, at) => `dist/chunk-${at}.js`);
  const committed = () => project((code) => {
    mkdirSync(join(code, "dist"), { recursive: true });
    for (const file of FILES) writeFileSync(join(code, file), `console.log("${file}", 1);\n`);
    writeFileSync(join(code, "dist", "kept.js"), "console.log(0);\n");
  });

  test("a Unit whose build rewrites it stops the check, with the entry that keeps dist", () => {
    const pd = committed();
    const child = started(pd);
    writeFileSync(join(child, "dist", "index.js"), "console.log(2);\n");
    git(child, ["add", "--", "dist/index.js"]);
    for (const file of FILES) writeFileSync(join(child, file), `console.log("${file}", 2);\n`);
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain("changes to tracked files dist/chunk-0.js, dist/chunk-1.js");
    expect(stopped.detail).toContain("and 3 more would not land");
    expect(stopped.detail).toContain('add the folder to .aidlc-source-paths.json');
    expect(stopped.detail).toContain('for example {"version":1,"paths":["dist"]}');
  });

  test("past ten files the way back names the folder, and running it goes on with the new file kept on disk", () => {
    const pd = committed();
    const child = started(pd);
    writeFileSync(join(child, "dist", "index.js"), "console.log(2);\n");
    git(child, ["add", "--", "dist/index.js"]);
    for (const file of FILES) writeFileSync(join(child, file), `console.log("${file}", 2);\n`);
    rmSync(join(child, "dist", "kept.js"));
    const stopped = checked(pd);
    const command = /To leave them out, run (git rm -r -q --cached --ignore-unmatch -- dist) and (git restore --source=[0-9a-f]{40} --staged --worktree -- dist) there\./
      .exec(stopped.detail ?? "");
    expect(command, stopped.detail).not.toBeNull();
    expect((stopped.detail ?? "").length).toBeLessThan(1500);

    for (const run of (command as RegExpExecArray).slice(1)) git(child, run.split(" ").slice(1));
    expect(checked(pd).code).toBe(0);
    expect(readFileSync(join(child, "dist", "index.js"), "utf-8")).toBe("console.log(2);\n");
    expect(readFileSync(join(child, "dist", "kept.js"), "utf-8")).toBe("console.log(0);\n");
  });
});

describe("what is not the Unit's", () => {
  test("in a code repository beside the records, a build/ fix committed while a Unit waits is still on main after the landing", () => {
    const pd = fixture(["alpha"], CHECK, false, "app", "off"); // records in pd, code in the repository pd/app
    const app = join(pd, "app");
    const web = "src/web/build/build-web.ts";
    const put = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    const commit = (repo: string, message: string) => {
      git(repo, ["add", "-A", "--", "src"]);
      git(repo, ["commit", "-qm", message]);
    };
    put(join(app, web), "export const web = 1;\n");
    commit(app, "a tracked file under build/");
    approvePlan(pd, "alpha", "first");
    expect(prepare(pd).code).toBe(0);

    // The person, on main, while the Unit waits.
    put(join(app, web), "export const web = 7;\n");
    put(join(app, "src/other.ts"), "export const other = 5;\n");
    commit(app, "my fix");
    approvePlan(pd, "alpha", "revised");
    expect(prepare(pd).code).toBe(0); // moves the waiting worktree forward to main

    // The Unit writes src/alpha.ts and its two records, nothing else.
    put(join(wt(pd), "src/alpha.ts"), "export const alpha = 6;\n");
    put(join(codeGenerationRecordDir(wt(pd), "alpha"), "code-summary.md"), "# alpha\n");
    put(join(codeGenerationRecordDir(wt(pd), "alpha"), "traceability.json"), "{}\n");
    const check = swarm(pd, ["check", "alpha"]);
    expect(check.code, check.out).toBe(0);
    reviewRevisedSource(pd);
    expect(swarm(pd, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]).code).toBe(0);
    const merged = runCheckpointTool(pd, "tools/aidlc-worktree.ts",
      ["merge", "--slug", "alpha", "--target", "main", "--strategy", "squash", "--project-dir", pd]);
    expect(merged.code, `${merged.out}\n${merged.err}`).toBe(0);
    expect(readFileSync(join(app, web), "utf-8")).toBe("export const web = 7;\n");
  });

  test("a build/ change the person committed stays theirs while their checkout is on another branch", () => {
    const pd = project();
    writeFileSync(join(pd, TOOL), "export const tool = 7;\n");
    git(pd, [...ID, "commit", "-qm", "person: tool 7", "--", TOOL]);
    started(pd);
    git(pd, ["checkout", "-q", "-b", "other", "HEAD~1"]);
    expect(checked(pd).code).toBe(0);
  });

  test("a committed build/ change still stops while the person's checkout is on a branch that holds it", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    git(child, [...ID, "commit", "-qm", "worker: tool", "--", TOOL]);
    git(pd, ["checkout", "-q", "-b", "try", git(child, ["rev-parse", "HEAD"])]);
    expect(checked(pd).detail).toContain(`changes to tracked file ${TOOL} would land without review`);
  });

  test("the Unit amending the commit it started from does not make that commit's build/ change its own", () => {
    const pd = project();
    writeFileSync(join(pd, TOOL), "export const tool = 7;\n");
    git(pd, [...ID, "commit", "-qm", "person: tool 7", "--", TOOL]);
    const child = started(pd);
    git(child, [...ID, "commit", "-q", "--amend", "--no-edit", "--", "src/alpha.ts"]);
    expect(checked(pd).code).toBe(0);
  });

  test("a Git repository a build cloned into build/ is output, not a change", () => {
    const pd = project();
    const child = started(pd);
    const clone = join(child, "src", "alpha", "build", "_deps", "fmt-src");
    mkdirSync(clone, { recursive: true });
    git(clone, ["init", "-q"]);
    writeFileSync(join(clone, "a.c"), "int a;\n");
    git(clone, ["add", "."]);
    git(clone, [...ID, "commit", "-qm", "x"]);
    expect(checked(pd).code).toBe(0);
  });
});

// A plain repository with tracked files under build/, for the cases that need
// Git state a swarm fixture cannot set up: file times, index bits.
function plainRepo(files: readonly string[], text = "export const tool = 1;\n"): string {
  const repoDir = mkdtempSync(join(tmpdir(), "aidlc-build-plain-"));
  subs.push(repoDir);
  git(repoDir, ["init", "-q", "-b", "main"]);
  for (const path of files) {
    mkdirSync(join(repoDir, path, ".."), { recursive: true });
    writeFileSync(join(repoDir, path), text);
  }
  git(repoDir, ["add", "-A"]);
  git(repoDir, [...ID, "commit", "-qm", "init"]);
  return repoDir;
}

// Runs every command the line's way back gives, as a person would in bash.
function followWayBack(repoDir: string, line: string): void {
  const way = /To leave (?:it|them) out, run (.*?) there[.,]/.exec(line);
  expect(way, line).not.toBeNull();
  for (const command of (way as RegExpExecArray)[1].split(" and ")) {
    const run = Bun.spawnSync(["bash", "-c", command], { cwd: repoDir });
    expect(run.exitCode, `${command}\n${run.stderr}`).toBe(0);
  }
}

describe("a file Git is told to skip", () => {
  test("a skip-worktree file's way back clears the bit first, and running it goes on", () => {
    const pd = project();
    const child = started(pd);
    git(child, ["update-index", "--skip-worktree", TOOL]);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    const stopped = checked(pd);
    expect(stopped.detail).toContain(`run git update-index --no-skip-worktree -- ${TOOL} and git restore --staged --worktree -- ${TOOL} there`);

    followWayBack(child, stopped.detail ?? "");
    expect(checked(pd).code).toBe(0);
    expect(readFileSync(join(child, TOOL), "utf-8")).toBe("export const tool = 1;\n");
  });

  test("at a landing, and past ten files, the way back clears the bit too and leads back", () => {
    for (const count of [1, 12]) {
      const files = Array.from({ length: count }, (_, at) => `build/f${at}.ts`);
      const repoDir = plainRepo(files);
      for (const file of files) {
        git(repoDir, ["update-index", "--skip-worktree", file]);
        writeFileSync(join(repoDir, file), "export const tool = 22;\n");
      }
      const head = git(repoDir, ["rev-parse", "HEAD"]);
      const found = sourceBoundaryDroppedTrackedPaths(repoDir, head) as { paths: string[] };
      expect(found.paths).toHaveLength(count);
      followWayBack(repoDir, droppedTrackedPathsMessage(repoDir, found.paths, head, "the merge again", true));
      expect(sourceBoundaryDroppedTrackedPaths(repoDir, head), `${count} files`).toEqual({ paths: [] });
    }
  });

  test("an assume-unchanged file's way back runs as it is", () => {
    const repoDir = plainRepo([TOOL]);
    git(repoDir, ["update-index", "--assume-unchanged", TOOL]);
    writeFileSync(join(repoDir, TOOL), "export const tool = 2;\n");
    const found = sourceBoundaryDroppedTrackedPaths(repoDir, "HEAD") as { paths: string[] };
    expect(found.paths).toEqual([TOOL]);
    followWayBack(repoDir, droppedTrackedPathsMessage(repoDir, found.paths, "HEAD", "the check again"));
    expect(sourceBoundaryDroppedTrackedPaths(repoDir, "HEAD")).toEqual({ paths: [] });
  });
});

describe("an edit in the same second the index was written", () => {
  // The edit keeps the file's size and time, so only Git's racy-entry rule (an
  // entry as new as the index is read again) can see it. ctime is left out so
  // the case does not hang on the clock.
  const T = new Date(2020, 0, 1, 10, 0, 0);
  const racy = (bit: string | null, edited: boolean) => {
    const repoDir = plainRepo([TOOL]);
    git(repoDir, ["config", "core.trustctime", "false"]);
    utimesSync(join(repoDir, TOOL), T, T);
    git(repoDir, ["update-index", "--refresh"]);
    if (bit !== null) git(repoDir, ["update-index", bit, TOOL]);
    if (edited) writeFileSync(join(repoDir, TOOL), "export const tool = 2;\n");
    utimesSync(join(repoDir, TOOL), T, T);
    utimesSync(git(repoDir, ["rev-parse", "--path-format=absolute", "--git-path", "index"]), T, T);
    return sourceBoundaryDroppedTrackedPaths(repoDir, "HEAD");
  };

  test("is seen, with or without a bit that hides it", () => {
    for (const bit of [null, "--assume-unchanged", "--skip-worktree"]) {
      expect(racy(bit, true), String(bit)).toEqual({ paths: [TOOL] });
    }
  });

  test("a file nobody changed in that second is still untouched", () => {
    for (const bit of [null, "--assume-unchanged", "--skip-worktree"]) {
      expect(racy(bit, false), String(bit)).toEqual({ paths: [] });
    }
  });
});

describe("what the check still sees", () => {
  test("an edit under assume-unchanged or skip-worktree", () => {
    for (const bit of ["--assume-unchanged", "--skip-worktree"]) {
      const pd = project();
      const child = started(pd);
      git(child, ["update-index", bit, TOOL]);
      writeFileSync(join(child, TOOL), "export const tool = 2;\n");
      expect(checked(pd).detail, bit).toContain(`changes to tracked file ${TOOL} would not land`);
    }
  });

  test("a submodule under build/ moved to another commit, and the way back puts its checkout back too", () => {
    const sub = mkdtempSync(join(tmpdir(), "aidlc-build-sub-"));
    subs.push(sub);
    git(sub, ["init", "-q", "-b", "main"]);
    writeFileSync(join(sub, "s.txt"), "1\n");
    git(sub, ["add", "."]);
    git(sub, [...ID, "commit", "-qm", "s1"]);
    const pd = project((code) => git(code, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "src/alpha/build/sub"]));
    const child = started(pd);
    git(child, ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]);
    const inner = join(child, "src", "alpha", "build", "sub");
    writeFileSync(join(inner, "s.txt"), "2\n");
    git(inner, [...ID, "commit", "-qam", "s2"]);

    const stopped = checked(pd);
    const command = /run (git restore --staged --worktree -- \S+) and (git submodule update --init -- \S+) there/.exec(stopped.detail ?? "");
    expect(command, stopped.detail).not.toBeNull();
    for (const run of (command as RegExpExecArray).slice(1)) git(child, ["-c", "protocol.file.allow=always", ...run.split(" ").slice(1)]);
    expect(checked(pd).code).toBe(0);
  });

  test("a sparse checkout: a file outside its cone a build wrote back counts, one it left off disk does not", () => {
    const repoDir = mkdtempSync(join(tmpdir(), "aidlc-build-sparse-"));
    subs.push(repoDir);
    git(repoDir, ["init", "-q", "-b", "main"]);
    for (const [path, text] of [["src/build/tool.ts", "1\n"], ["other/build/x.js", "1\n"], ["other/y.ts", "y\n"]]) {
      mkdirSync(join(repoDir, path, ".."), { recursive: true });
      writeFileSync(join(repoDir, path), text);
    }
    git(repoDir, ["add", "-A"]);
    git(repoDir, [...ID, "commit", "-qm", "init"]);
    git(repoDir, ["sparse-checkout", "set", "--cone", "src"]);
    expect(sourceBoundaryDroppedTrackedPaths(repoDir, "HEAD")).toEqual({ paths: [] });
    mkdirSync(join(repoDir, "other", "build"), { recursive: true });
    writeFileSync(join(repoDir, "other", "build", "x.js"), "regenerated\n");
    expect(sourceBoundaryDroppedTrackedPaths(repoDir, "HEAD")).toEqual({ paths: ["other/build/x.js"] });
  });

  test("a registry the boundary cannot use is named, not Git", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, ".aidlc-source-paths.json"), "{not json");
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain("AI-DLC cannot use .aidlc-source-paths.json as it is now");
  });
});

describe("after finalize", () => {
  test("an edit to a tracked file under build/ stops the landing and the worktree stays", () => {
    const pd = project();
    const child = started(pd);
    reviewAndFinalize(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");

    const landed = merge(pd);
    expect(landed.code, `${landed.out}\n${landed.err}`).not.toBe(0);
    const said = `${landed.out}\n${landed.err}`;
    expect(said).toContain(`changes to tracked file ${TOOL} would not land`);
    expect(said).toContain("then run the check, the review and finalize again, then the merge");
    expect(existsSync(child)).toBe(true);
    expect(readFileSync(join(child, TOOL), "utf-8")).toBe("export const tool = 2;\n");
    expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 1;\n");
  });

  test("a committed edit stops the landing too, and restoring from the Source Commit lets it land", () => {
    const pd = project();
    const child = started(pd);
    reviewAndFinalize(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    git(child, [...ID, "commit", "-qm", "worker: tool", "--", TOOL]);

    const stopped = merge(pd);
    expect(stopped.code, `${stopped.out}\n${stopped.err}`).not.toBe(0);
    const command = /run (git restore --source=[0-9a-f]{40} --staged --worktree -- \S+) there/.exec(`${stopped.out}\n${stopped.err}`);
    expect(command, `${stopped.out}\n${stopped.err}`).not.toBeNull();
    expect(existsSync(child)).toBe(true);

    git(child, (command as RegExpExecArray)[1].split(" ").slice(1));
    const landed = merge(pd);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(landedFiles(pd)).toEqual(["src/alpha.ts"]);
  });
});

describe("what stays out without a word", () => {
  test("build output Git does not track", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, "src", "alpha", "build", "tool.js"), "exports.tool = 1;\n");
    mkdirSync(join(child, "dist"), { recursive: true });
    writeFileSync(join(child, "dist", "bundle.js"), "console.log(1);\n");

    reviewAndFinalize(pd);
    expect(merge(pd).code).toBe(0);
    expect(landedFiles(pd)).toEqual(["src/alpha.ts"]);
  });

  test("a tracked file nobody touched that only a line-ending rule makes look changed", () => {
    const pd = project((code) => {
      mkdirSync(join(code, "dist"), { recursive: true });
      writeFileSync(join(code, "dist", "index.js"), "console.log(1);\r\nconsole.log(2);\r\n");
      // Older than the index, so Git keeps the CRLF blob rather than hashing it again under the rule.
      utimesSync(join(code, "dist", "index.js"), new Date(2020, 0, 1), new Date(2020, 0, 1));
      git(code, ["add", "--", "dist/index.js"]);
      git(code, [...ID, "commit", "-qm", "CRLF output before the rule"]);
      writeFileSync(join(code, ".gitattributes"), "dist/** text eol=lf\n");
    });
    expect(git(pd, ["cat-file", "-p", "HEAD:dist/index.js"])).toContain("\r");
    started(pd);
    reviewAndFinalize(pd);
    expect(merge(pd).code).toBe(0);
    expect(landedFiles(pd)).toEqual(["src/alpha.ts"]);
  });
});
