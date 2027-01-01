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
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { boltSlugForUnit } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { codeGenerationRecordDir } from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import {
  cleanupCheckpointFixtures, fixtureWithSource, git, prepare, reviewRevisedSource, runCheckpointTool, swarm, wt,
  writeUnitSource,
} from "../harness/swarm-checkpoint.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
afterEach(cleanupCheckpointFixtures);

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
      `add the folder to .aidlc-source-paths.json at the root of the Unit's worktree ${child}, ` +
        'for example {"version":1,"paths":["src/alpha/build"]}; it lands with the Unit, so list it, and every file ' +
        "under that folder, in the Unit's source manifest, then run the check and the review again, then finalize",
    );
    expect(stopped.detail).toContain(`run git restore --staged --worktree -- ${TOOL} there`);
    expect(readFileSync(join(child, TOOL), "utf-8")).toBe("export const tool = 2;\n");
  });

  test("listing the folder in the worktree's registry, as the line says, lands the change", () => {
    const pd = project();
    const child = started(pd);
    writeFileSync(join(child, TOOL), "export const tool = 2;\n");
    expect(checked(pd).code).toBe(1);

    writeFileSync(join(child, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, paths: ["src/alpha/build"] }));
    reviewAndFinalize(pd, ["src/alpha.ts", TOOL, ".aidlc-source-paths.json"]);
    const landed = merge(pd);
    expect(landed.code, `${landed.out}\n${landed.err}`).toBe(0);
    expect(landedFiles(pd)).toContain(TOOL);
    expect(readFileSync(join(pd, TOOL), "utf-8")).toBe("export const tool = 2;\n");
    expect(readFileSync(join(pd, ".aidlc-source-paths.json"), "utf-8")).toContain("src/alpha/build");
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
    expect(stopped.detail).toContain(`run git rm --cached -- ${added} there`);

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
    expect(stopped.detail).toContain(`run git rm --cached -- ${forced} there`);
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
    expect(stopped.detail).toContain(`run git rm --cached -- ${added} there, then commit that`);

    writeFileSync(join(child, ".aidlc-source-paths.json"), JSON.stringify({ version: 1, paths: ["src/alpha/build"] }));
    reviewAndFinalize(pd, ["src/alpha.ts", TOOL, added, ".aidlc-source-paths.json"]);
    expect(merge(pd).code).toBe(0);
    expect(landedFiles(pd)).toContain(added);
  });
});

describe("a way round the check", () => {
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
    expect(stopped.detail).toContain(`changes to tracked file ${helper} would not land`);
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
  test("a Unit whose build rewrites it stops the check, with the entry that keeps dist", () => {
    const pd = project((code) => {
      mkdirSync(join(code, "dist"), { recursive: true });
      writeFileSync(join(code, "dist", "index.js"), "console.log(1);\n");
    });
    const child = started(pd);
    writeFileSync(join(child, "dist", "index.js"), "console.log(2);\n");
    const stopped = checked(pd);
    expect(stopped.code).toBe(1);
    expect(stopped.detail).toContain("changes to tracked file dist/index.js would not land");
    expect(stopped.detail).toContain('for example {"version":1,"paths":["dist"]}');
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
