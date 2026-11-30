// covers: subcommand:aidlc-worktree:merge, audit:SWARM_SOURCE_MERGED
//
// Files the person staged in the main checkout themselves, while parallel Units
// build, stay out of every Unit's landing and stay staged as they were: a whole
// new file, part of a file, a deletion, a rename, a file in a folder the Unit
// writes, beside a Unit with nothing to change, for the batch's first landing
// and the later ones, landed as a squash or as a merge commit. Their own git
// hooks see only the landing, and the line about their hooks is said only when
// a hook changed something. A staged change to a file the Unit also changes
// stops the landing in the words it always has, with nothing changed. At a stop
// (their hook refused the commit, or the landing clashed) the step says how to
// keep their files out of the Unit's commit, and the way to drop the landing
// unstages their files first, so it deletes nothing of theirs. A stop or a kill
// while git merges, git's own maintenance, and another program holding the
// index leave every change of theirs on disk; the stop and held-index cases
// drive git through a POSIX shell, so they run on Linux and macOS, and on
// Windows, where Ctrl+C is the only stop, the rest run. With nothing staged,
// the landing makes the git calls every landing makes.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditBlockField, boltSlugForUnit, readAuditShardEvents } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  ISOLATED_GIT_ENV, cleanupCheckpointFixtures, fixtureWithSource, git, reviewRevisedSource, runCheckpointTool, swarm, wt,
} from "../harness/swarm-checkpoint.ts";
import { AIDLC_SRC } from "../harness/fixtures.ts";
import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);
// Temp folders a case makes beside its fixture.
const scratch: string[] = [];
const scratchDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterEach(() => {
  cleanupCheckpointFixtures();
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

const POSIX = process.platform !== "win32";
const PART = ["line1", "line2", "line3", "line4", "line5", "line6", "line7", "line8"];
const lines = (rows: string[]) => `${rows.join("\n")}\n`;

type Run = { code: number | null; out: string; err: string };
type Notices = { notices?: string[]; status?: string; next?: string; commit_sha?: string };

function raw(pd: string, args: string[]): Run {
  const r = Bun.spawnSync(["git", ...args], { cwd: pd, env: ISOLATED_GIT_ENV, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function land(pd: string, unit: string, strategy = "squash", env: NodeJS.ProcessEnv = ISOLATED_GIT_ENV): Run {
  return runCheckpointTool(pd, "tools/aidlc-worktree.ts", [
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", strategy, "--project-dir", pd,
  ], undefined, env);
}

// alpha and beta, built in parallel and reviewed READY, under Guard Policy off
// as the feature scope sets it. The person's project has docs of its own.
function built(opts: { changed?: string[]; extra?: boolean; shared?: boolean } = {}): string {
  const changed = opts.changed ?? ["alpha", "beta"];
  const pd = fixtureWithSource((code) => {
    mkdirSync(join(code, "docs"), { recursive: true });
    writeFileSync(join(code, "docs", "part.md"), lines(PART));
    writeFileSync(join(code, "docs", "old.md"), "gone\n");
    writeFileSync(join(code, "docs", "before.md"), "ren\nren\nren\n");
  }, ["alpha", "beta"], "off");
  const prepared = swarm(pd, ["prepare", "--batch", "1", "--units", "alpha,beta", "--base", "main"]);
  expect(prepared.code, `${prepared.out}\n${prepared.err}`).toBe(0);
  for (const [index, unit] of ["alpha", "beta"].entries()) {
    const writes: string[] = [];
    if (changed.includes(unit)) {
      writeFileSync(join(wt(pd, unit), "src", `${unit}.ts`), `export const ${unit} = ${index + 2};\n`);
      writes.push(`src/${unit}.ts`);
      if (opts.extra) {
        mkdirSync(join(wt(pd, unit), "src", unit), { recursive: true });
        writeFileSync(join(wt(pd, unit), "src", unit, "extra.ts"), `export const extra = "${unit}";\n`);
        writes.push(`src/${unit}/extra.ts`);
      }
      if (opts.shared) {
        writeFileSync(join(wt(pd, unit), "src", "shared.ts"), `export const shared = ${index + 2};\n`);
        writes.push("src/shared.ts");
      }
    }
    const checked = swarm(pd, ["check", unit]);
    expect(checked.code, `${checked.out}\n${checked.err}`).toBe(0);
    reviewRevisedSource(pd, unit, writes);
  }
  const finalized = swarm(pd, ["finalize", "--batch", "1", "--units", "alpha,beta", "--claimed", "alpha,beta"]);
  expect(finalized.code, `${finalized.out}\n${finalized.err}`).toBe(0);
  return pd;
}

type Shape = "notes" | "readme" | "hunk" | "deletion" | "rename" | "inside";
// What each shape leaves staged, by every path git names for it (a rename is its two paths).
const SHAPE_PATHS: Record<Exclude<Shape, "inside">, string[]> = {
  notes: ["notes.md"], readme: ["README.md"], hunk: ["docs/part.md"], deletion: ["docs/old.md"],
  rename: ["docs/after.md", "docs/before.md"],
};

function stage(pd: string, shapes: Shape[], unit = "alpha"): string[] {
  const paths: string[] = [];
  for (const shape of shapes) {
    if (shape === "notes") { writeFileSync(join(pd, "notes.md"), "my notes\n"); git(pd, ["add", "notes.md"]); }
    if (shape === "readme") { writeFileSync(join(pd, "README.md"), "seed, my edit\n"); git(pd, ["add", "README.md"]); }
    if (shape === "hunk") {
      writeFileSync(join(pd, "docs", "part.md"), lines(["LINE1", ...PART.slice(1)]));
      git(pd, ["add", "docs/part.md"]);
      writeFileSync(join(pd, "docs", "part.md"), lines(["LINE1", ...PART.slice(1, 7), "LINE8 not staged"]));
    }
    if (shape === "deletion") git(pd, ["rm", "-q", "docs/old.md"]);
    if (shape === "rename") git(pd, ["mv", "docs/before.md", "docs/after.md"]);
    if (shape === "inside") {
      mkdirSync(join(pd, "src", unit), { recursive: true });
      writeFileSync(join(pd, "src", unit, "todo.md"), "todo\n");
      git(pd, ["add", `src/${unit}/todo.md`]);
      paths.push(`src/${unit}/todo.md`);
    } else paths.push(...SHAPE_PATHS[shape]);
  }
  return paths.sort();
}

// Their staged entries, what differs on disk from them, and the bytes, path by path.
function theirs(pd: string, paths: string[]): string {
  const cached = raw(pd, ["diff-index", "--cached", "--no-renames", "--ita-invisible-in-index", "HEAD", "--", ...paths]).out;
  const files = raw(pd, ["diff", "--name-status", "--no-renames", "--", ...paths]).out;
  const untracked = raw(pd, ["ls-files", "--others", "--", ...paths]).out;
  const bytes = paths.map((path) => `${path}=${existsSync(join(pd, path)) ? JSON.stringify(readFileSync(join(pd, path), "utf-8")) : "absent"}`);
  return [cached, files, untracked, ...bytes].join("\n");
}

function onDisk(pd: string, paths: string[]): string {
  return paths.map((path) => `${path}=${existsSync(join(pd, path)) ? JSON.stringify(readFileSync(join(pd, path), "utf-8")) : "absent"}`).join("\n");
}

// A system temp folder of the landing's own, to see what it leaves there.
function ownTemp(): { env: NodeJS.ProcessEnv; left: () => string[] } {
  const dir = scratchDir("aidlc-test-temp-");
  return { env: { ...ISOLATED_GIT_ENV, TMPDIR: dir, TEMP: dir, TMP: dir }, left: () => readdirSync(dir) };
}

const landed = (pd: string) => raw(pd, ["diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", "HEAD^1", "HEAD"]).out
  .split("\n").filter(Boolean).sort();
const notices = (run: Run) => (JSON.parse(run.out) as Notices).notices;
const kept = (unit: string, paths: string[]) => `You changed ${paths.join(", ")} during the build; kept them and merged unit ${unit}.`;

function hook(pd: string, body: string[]): void {
  const dir = join(pd, ".git", "hooks");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pre-commit"), ["#!/bin/sh", ...body, ""].join("\n"));
  chmodSync(join(dir, "pre-commit"), 0o755);
}

// The steps a stop's `next` names for dropping the landing, in order: a copy of
// a staged version the unstage would drop, the unstage, then `git reset --merge`.
function runNamedDrop(pd: string, next: string): void {
  const spans = [...next.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const copy = spans.find((span) => span.startsWith("git checkout-index --prefix=staged-versions/ -- "));
  const restore = spans.find((span) => span.startsWith("git restore --staged -- "));
  expect(restore, next).toBeDefined();
  expect(spans).toContain("git reset --merge");
  if (copy !== undefined) git(pd, copy.split(" ").slice(1));
  git(pd, restore!.split(" ").slice(1));
  git(pd, ["reset", "--merge"]);
}

describe("a file you staged yourself stays out of the batch's first landing", () => {
  test("a whole new file: the commit holds only the Unit's file, it stays staged, and nothing blames your hooks", () => {
    const pd = built();
    const paths = stage(pd, ["notes"]);
    const before = theirs(pd, paths);
    const temp = ownTemp();
    const r = land(pd, "alpha", "squash", temp.env);
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(notices(r)).toEqual([kept("alpha", ["notes.md"])]);
    expect(landed(pd)).toEqual(["src/alpha.ts"]);
    expect(theirs(pd, paths)).toBe(before);
    expect(temp.left().filter((name) => name.startsWith("aidlc-landing-index-"))).toEqual([]);
  });

  for (const shape of ["hunk", "deletion", "rename", "inside"] as const) {
    test(`${shape === "hunk" ? "part of a file" : shape === "inside" ? "a file in a folder the Unit writes" : `a ${shape}`}: stays staged as it was, out of the commit`, () => {
      const pd = built({ extra: shape === "inside" });
      const paths = stage(pd, [shape]);
      const before = theirs(pd, paths);
      const r = land(pd, "alpha");
      expect(r.code, `${r.out}\n${r.err}`).toBe(0);
      expect(landed(pd)).toEqual(shape === "inside" ? ["src/alpha.ts", "src/alpha/extra.ts"] : ["src/alpha.ts"]);
      expect(theirs(pd, paths)).toBe(before);
      expect((notices(r) ?? []).filter((line) => line.includes("hook"))).toEqual([]);
    });
  }

  test("a Unit with nothing to change lands with no commit, and your file stays staged", () => {
    const pd = built({ changed: ["alpha"] });
    const paths = stage(pd, ["notes"]);
    const before = theirs(pd, paths);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const r = land(pd, "beta");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(theirs(pd, paths)).toBe(before);
  });

  test("a hook that stages what is staged again sees only the landing, and part of a file stays as you staged it", () => {
    const pd = built();
    const saw = join(pd, ".git", "hook-saw");
    hook(pd, [
      `git diff --cached --name-only >> "${saw}"`,
      "git diff --cached --name-only --diff-filter=ACM -z | xargs -0 git add --",
    ]);
    const paths = stage(pd, ["hunk"]);
    const before = theirs(pd, paths);
    const r = land(pd, "alpha");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(readFileSync(saw, "utf-8")).toBe("src/alpha.ts\n");
    expect(landed(pd)).toEqual(["src/alpha.ts"]);
    expect(theirs(pd, paths)).toBe(before);
  });

  test("a pre-commit formatter: the line names only the file it changed, and your file stays staged", () => {
    const pd = built();
    hook(pd, [`for f in $(git diff --cached --name-only -- 'src/*.ts'); do echo '// formatted' >> "$f"; git add -- "$f"; done`]);
    const paths = stage(pd, ["notes"]);
    const before = theirs(pd, paths);
    const r = land(pd, "alpha");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(notices(r)).toEqual([kept("alpha", ["notes.md"]), "Your pre-commit hook changed 1 file while landing Unit alpha: src/alpha.ts."]);
    expect(git(pd, ["show", "HEAD:src/alpha.ts"])).toBe("export const alpha = 2;\n// formatted");
    expect(raw(pd, ["status", "--porcelain=v1", "--", "src/alpha.ts"]).out).toBe("");
    expect(theirs(pd, paths)).toBe(before);
  });

  test("a post-commit hook that stages a file: it stays staged, and so does yours", () => {
    const pd = built();
    const dir = join(pd, ".git", "hooks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "post-commit"), "#!/bin/sh\necho generated > gen.txt\ngit add gen.txt\n");
    chmodSync(join(dir, "post-commit"), 0o755);
    const paths = stage(pd, ["notes"]);
    const before = theirs(pd, paths);
    const r = land(pd, "alpha");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(landed(pd)).toEqual(["src/alpha.ts"]);
    expect(raw(pd, ["status", "--porcelain=v1", "--", "gen.txt"]).out).toBe("A  gen.txt\n");
    expect(theirs(pd, paths)).toBe(before);
  });

  test("a hook that also stages a file of yours leaves it staged as you staged it", () => {
    const pd = built();
    const dir = join(pd, ".git", "hooks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "post-commit"), "#!/bin/sh\necho generated > gen.txt\necho 'from the hook' >> notes.md\ngit add gen.txt notes.md\n");
    chmodSync(join(dir, "post-commit"), 0o755);
    const paths = stage(pd, ["notes"]);
    const staged = raw(pd, ["diff-index", "--cached", "--no-renames", "HEAD", "--", ...paths]).out;
    const r = land(pd, "alpha");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(raw(pd, ["status", "--porcelain=v1", "--", "gen.txt"]).out).toBe("A  gen.txt\n");
    expect(raw(pd, ["diff-index", "--cached", "--no-renames", "HEAD", "--", ...paths]).out).toBe(staged);
    expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\nfrom the hook\n");
  });

  test("a change you staged that is the Unit's own, byte for byte, lands whole with the Unit", () => {
    const pd = built();
    writeFileSync(join(pd, "src", "alpha.ts"), "export const alpha = 2;\n");
    git(pd, ["add", "src/alpha.ts"]);
    const paths = stage(pd, ["notes"]);
    const r = land(pd, "alpha");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    const converged = readAuditShardEvents(pd).filter((row) => row.event === "SWARM_UNIT_CONVERGED" &&
      auditBlockField(row.block, "Unit name") === "alpha").at(-1)!;
    const source = auditBlockField(converged.block, "Source Commit")!;
    expect(git(pd, ["rev-parse", "HEAD^{tree}"])).toBe(git(pd, ["rev-parse", `${source}^{tree}`]));
    expect(raw(pd, ["diff-index", "--cached", "--name-only", "HEAD", "--", ...paths]).out).toBe("notes.md\n");
  });

  test("git's own upkeep after the landing keeps what you staged weeks ago", () => {
    const pd = built();
    // Two packs and a limit of one: the landing's commit starts git's upkeep, which repacks and prunes.
    git(pd, ["repack", "-q"]);
    const tree = git(pd, ["write-tree"]);
    const side = git(pd, ["-c", "user.name=t", "-c", "user.email=t@x", "commit-tree", tree, "-p", "HEAD", "-m", "side"]);
    git(pd, ["update-ref", "refs/heads/kept-side", side]);
    git(pd, ["repack", "-q"]);
    for (const [key, value] of [["gc.autoPackLimit", "1"], ["gc.autoDetach", "false"], ["maintenance.autoDetach", "false"]]) {
      git(pd, ["config", key, value]);
    }
    const paths = stage(pd, ["notes", "hunk"]);
    const weeksAgo = new Date(Date.now() - 21 * 24 * 3600 * 1000);
    for (const path of paths) {
      const blob = git(pd, ["rev-parse", `:${path}`]);
      const loose = join(pd, ".git", "objects", blob.slice(0, 2), blob.slice(2));
      chmodSync(loose, 0o644);
      utimesSync(loose, weeksAgo, weeksAgo);
    }
    const before = theirs(pd, paths);
    const r = land(pd, "alpha");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(raw(pd, ["diff", "--cached", "--stat"]).code).toBe(0);
    expect(theirs(pd, paths)).toBe(before);
  });
});

describe("every later landing goes around the files you staged", () => {
  for (const strategy of ["squash", "merge"]) {
    test(`${strategy}: each shape at once, the Unit lands and your index is as it was`, () => {
      const pd = built();
      expect(land(pd, "alpha", strategy).code).toBe(0);
      const paths = stage(pd, ["notes", "hunk", "deletion", "rename"], "beta");
      const before = theirs(pd, paths);
      const r = land(pd, "beta", strategy);
      expect(r.code, `${r.out}\n${r.err}`).toBe(0);
      expect(landed(pd)).toEqual(["src/beta.ts"]);
      expect(theirs(pd, paths)).toBe(before);
    });
  }

  test("merge: the first landing is a merge commit holding only the Unit's change", () => {
    const pd = built();
    const paths = stage(pd, ["notes", "hunk"]);
    const before = theirs(pd, paths);
    const r = land(pd, "alpha", "merge");
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(git(pd, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ")).toHaveLength(3);
    expect(landed(pd)).toEqual(["src/alpha.ts"]);
    expect(theirs(pd, paths)).toBe(before);
  });
});

describe("a staged change to a file the Unit also changes stops the landing as it always has", () => {
  for (const when of ["first", "later"]) {
    for (const strategy of ["squash", "merge"]) {
      test(`${strategy}, ${when} landing: the same words, nothing changed`, () => {
        const pd = built();
        if (when === "later") expect(land(pd, "alpha", strategy).code).toBe(0);
        const unit = when === "first" ? "alpha" : "beta";
        writeFileSync(join(pd, "src", `${unit}.ts`), `export const ${unit} = 9;\n`);
        git(pd, ["add", `src/${unit}.ts`]);
        const paths = [...stage(pd, ["notes"]), `src/${unit}.ts`].sort();
        const before = theirs(pd, paths);
        const head = git(pd, ["rev-parse", "HEAD"]);
        const r = land(pd, unit, strategy);
        expect(r.code).toBe(1);
        expect((JSON.parse(r.err) as { error: string }).error).toBe(
          `[slug=${unit}] Unit ${unit}'s landing changes src/${unit}.ts, which has changes not committed in ${pd}, so git did not start it and nothing in the checkout changed. Commit those changes in ${pd}, then run this same merge again.`,
        );
        expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
        expect(theirs(pd, paths)).toBe(before);
        expect(existsSync(join(pd, ".git", "SQUASH_MSG")) || existsSync(join(pd, ".git", "MERGE_HEAD"))).toBe(false);
      });
    }
  }
});

describe("git refuses a later landing over a change of yours not staged", () => {
  test("the stop names the file it always named, and your staged file is staged as before", () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    writeFileSync(join(pd, "src", "beta.ts"), "export const beta = 9;\n");
    const paths = stage(pd, ["notes"], "beta");
    const before = theirs(pd, paths);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const r = land(pd, "beta");
    expect(r.code).toBe(1);
    expect((JSON.parse(r.err) as { error: string }).error).toContain(
      `Unit beta's landing changes src/beta.ts, which has changes not committed in ${pd}, so git did not start it and nothing in the checkout changed.`,
    );
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(theirs(pd, paths)).toBe(before);
    expect(readFileSync(join(pd, "src", "beta.ts"), "utf-8")).toBe("export const beta = 9;\n");
  });
});

describe("at a stop, the step keeps your staged files out of the Unit's commit and the drop deletes nothing of yours", () => {
  const refuse = ["echo 'lint: not today' >&2", "exit 1"];

  for (const [name, shapes] of [["a new file and an edit", ["notes", "readme"]], ["a rename and a deletion", ["rename", "deletion"]]] as const) {
    test(`your hook refuses the landing with ${name} of yours staged: the steps it names keep every one on disk`, () => {
      const pd = built();
      hook(pd, refuse);
      const paths = stage(pd, [...shapes]);
      const files = onDisk(pd, paths);
      const r = land(pd, "alpha");
      expect(r.code).toBe(1);
      const stop = JSON.parse(r.out) as Notices;
      expect(stop.status).toBe("commit-refused");
      const listed = paths.join(" ");
      expect(stop.next).toBe(
        `Fix what it named (edit and \`git add\` in ${pd}, or pass --message for a commit-message rule), then run this same merge again: it finishes the staged landing. ` +
          `Finishing it commits everything staged in ${pd}, so your own staged files (${paths.join(", ")}) would be committed together with Unit alpha's changes. ` +
          `To keep them out, first run \`git restore --staged -- ${listed}\` in ${pd}: it only unstages them, and the files stay exactly as they are now. ` +
          "To leave Unit alpha's changes out instead, unstage your files with that command first, because `git reset --merge` on its own would also wipe what you staged yourself (a new file deleted, an edited one put back to its last commit); " +
          "then run `git reset --merge` there. Once Unit alpha's changes are committed or left out, stage your files again whenever you like.",
      );
      runNamedDrop(pd, stop.next!);
      expect(onDisk(pd, paths)).toBe(files);
      expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 1;\n");
      expect(existsSync(join(pd, ".git", "SQUASH_MSG"))).toBe(false);
    });
  }

  test("a file you changed again after staging it: the steps it names keep a copy of the version you staged", () => {
    const pd = built();
    hook(pd, refuse);
    writeFileSync(join(pd, "README.md"), "seed, staged version\n");
    git(pd, ["add", "README.md"]);
    writeFileSync(join(pd, "README.md"), "seed, edited again after staging\n");
    const paths = stage(pd, ["notes"]);
    const r = land(pd, "alpha");
    expect(r.code).toBe(1);
    const next = (JSON.parse(r.out) as Notices).next!;
    expect(next).toContain(
      "To keep them out, unstage them. README.md is not the same as the version you staged, and unstaging drops that version, so if you want a copy of it, " +
        `first run \`git checkout-index --prefix=staged-versions/ -- README.md\` in ${pd}: it writes that version to staged-versions/README.md. ` +
        `Then run \`git restore --staged -- README.md notes.md\` in ${pd}: it only unstages them, and the files stay exactly as they are now. ` +
        "To leave Unit alpha's changes out instead, take the same steps first, because `git reset --merge` on its own",
    );
    runNamedDrop(pd, next);
    expect(readFileSync(join(pd, "staged-versions", "README.md"), "utf-8")).toBe("seed, staged version\n");
    expect(readFileSync(join(pd, "README.md"), "utf-8")).toBe("seed, edited again after staging\n");
    expect(onDisk(pd, paths)).toBe(onDisk(pd, ["notes.md"]));
    expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\n");
  });

  test("landed as a merge commit, your hook refuses: the steps it names drop it and keep your file, and nothing is left in the temp folder", () => {
    const pd = built();
    hook(pd, refuse);
    stage(pd, ["notes"]);
    const temp = ownTemp();
    const r = land(pd, "alpha", "merge", temp.env);
    expect(r.code).toBe(1);
    expect(temp.left().filter((name) => name.startsWith("aidlc-landing-index-"))).toEqual([]);
    const next = (JSON.parse(r.out) as Notices).next!;
    expect(next).toContain("so your own staged file (notes.md) would be committed together with Unit alpha's changes.");
    runNamedDrop(pd, next);
    expect(existsSync(join(pd, ".git", "MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\n");
    expect(readFileSync(join(pd, "src", "alpha.ts"), "utf-8")).toBe("export const alpha = 1;\n");
  });

  test("a hook that formats, stages and then refuses: the steps it names still go through", () => {
    const pd = built();
    hook(pd, [`for f in $(git diff --cached --name-only -- 'src/*.ts'); do echo '// formatted' >> "$f"; git add -- "$f"; done`, ...refuse]);
    const paths = stage(pd, ["notes"]);
    const r = land(pd, "alpha");
    expect(r.code).toBe(1);
    runNamedDrop(pd, (JSON.parse(r.out) as Notices).next!);
    expect(onDisk(pd, paths)).toBe(onDisk(pd, ["notes.md"]));
    expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\n");
  });

  test("with nothing of yours staged, the stop says what it always said", () => {
    const pd = built();
    hook(pd, refuse);
    const r = land(pd, "alpha");
    expect(r.code).toBe(1);
    expect((JSON.parse(r.out) as Notices).next).toBe(
      `Fix what it named (edit and \`git add\` in ${pd}, or pass --message for a commit-message rule), then run this same merge again: it finishes the staged landing. To drop the staged landing instead: \`git reset --merge\` in ${pd}.`,
    );
  });

  for (const strategy of ["squash", "merge"]) {
    test(`${strategy}: a later landing clashes with your file staged; dropping it keeps your file, and finishing it can leave your file out`, () => {
      for (const way of ["drop", "finish"]) {
        const pd = built({ shared: true });
        expect(land(pd, "alpha", strategy).code).toBe(0);
        const paths = stage(pd, ["notes"]);
        const before = theirs(pd, paths);
        const r = land(pd, "beta", strategy);
        expect(r.code).toBe(1);
        const clash = JSON.parse(r.out) as Notices;
        expect(clash.status).toBe("conflict");
        expect(theirs(pd, paths)).toBe(before);
        expect(clash.next).toContain(
          `Finishing it commits everything staged in ${pd}, so your own staged file (notes.md) would be committed together with Unit beta's changes. ` +
            `To keep it out, first run \`git restore --staged -- notes.md\` in ${pd}: it only unstages it, and the file stays exactly as it is now.`,
        );
        if (way === "drop") {
          runNamedDrop(pd, clash.next!);
          expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\n");
          expect(raw(pd, ["diff", "--name-only", "--diff-filter=U"]).out).toBe("");
          continue;
        }
        git(pd, ["restore", "--staged", "--", "notes.md"]);
        writeFileSync(join(pd, "src", "shared.ts"), "export const shared = 2;\nexport const sharedBeta = 3;\n");
        git(pd, ["add", "src/shared.ts"]);
        const finished = land(pd, "beta", strategy);
        expect(finished.code, `${finished.out}\n${finished.err}`).toBe(0);
        expect(landed(pd)).toEqual(["src/beta.ts", "src/shared.ts"]);
        expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\n");
      }
    });
  }
});

// A `git` first on PATH that runs the real one, and around `git merge` can wait,
// mark when it starts and ends, or take the index's lock the way another program would.
// `waitOn: "set-aside"` waits instead in the first write to the checkout's own index.
function slowGit(pd: string, opts: { wait?: boolean; lock?: boolean; waitOn?: "set-aside" }): { env: NodeJS.ProcessEnv; mark: string } {
  const bin = scratchDir("aidlc-test-git-");
  const mark = join(bin, "merge");
  const real = Bun.which("git")!;
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    opts.waitOn === "set-aside"
      ? `if [ "$1" = update-index ] && [ -z "$GIT_INDEX_FILE" ] && [ ! -e "${mark}.started" ]; then : > "${mark}.started"; sleep 3; fi`
      : `if [ "$1" = merge ]; then : > "${mark}.started"; ${opts.wait ? "sleep 3; " : ""}fi`,
    `"${real}" "$@"`,
    "status=$?",
    `if [ "$1" = merge ]; then : > "${mark}.done"; ${opts.lock ? `: > "${join(pd, ".git", "index.lock")}"; ` : ""}fi`,
    "exit $status",
    "",
  ].join("\n"));
  chmodSync(join(bin, "git"), 0o755);
  return { env: { ...ISOLATED_GIT_ENV, PATH: `${bin}:${process.env.PATH}` }, mark };
}

async function until(path: string): Promise<void> {
  for (let waited = 0; !existsSync(path); waited += 50) {
    if (waited > 120_000) throw new Error(`${path} never appeared`);
    await Bun.sleep(50);
  }
}

function landInBackground(pd: string, unit: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [join(AIDLC_SRC, "tools", "aidlc-worktree.ts"),
    "merge", "--slug", boltSlugForUnit(unit), "--target", "main", "--strategy", "squash", "--project-dir", pd,
  ], { cwd: pd, env: { ...env, AIDLC_PROJECT_DIR: pd, CLAUDE_PROJECT_DIR: pd }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  const ended = new Promise<{ code: number | null; signal: string | null; out: string }>((done) => {
    child.on("exit", (code, signal) => done({ code, signal, out }));
  });
  return { pid: child.pid!, ended };
}

describe("a stop or a kill while git merges leaves every change of yours", () => {
  test.skipIf(!POSIX)("a stop sent to AI-DLC alone: the merge finishes, the Unit lands, your files are staged as before", async () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    const paths = stage(pd, ["notes", "hunk"], "beta");
    const before = theirs(pd, paths);
    const { env, mark } = slowGit(pd, { wait: true });
    const run = landInBackground(pd, "beta", env);
    await until(`${mark}.started`);
    process.kill(run.pid, "SIGTERM");
    const ended = await run.ended;
    expect(ended.code, ended.out).toBe(0);
    expect(landed(pd)).toEqual(["src/beta.ts"]);
    expect(theirs(pd, paths)).toBe(before);
  });

  test.skipIf(!POSIX)("a stop sent while your files are being unstaged for the merge: the Unit still lands and they are staged as before", async () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    const paths = stage(pd, ["notes", "hunk"], "beta");
    const before = theirs(pd, paths);
    const { env, mark } = slowGit(pd, { waitOn: "set-aside" });
    const run = landInBackground(pd, "beta", env);
    await until(`${mark}.started`);
    process.kill(run.pid, "SIGTERM");
    const ended = await run.ended;
    expect(ended.code, ended.out).toBe(0);
    expect(landed(pd)).toEqual(["src/beta.ts"]);
    expect(theirs(pd, paths)).toBe(before);
  });

  test.skipIf(!POSIX)("Ctrl+C reaching AI-DLC and git: it ends as it always has, your files staged as before, nothing landed", async () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    const paths = stage(pd, ["notes", "hunk"], "beta");
    const before = theirs(pd, paths);
    const head = git(pd, ["rev-parse", "HEAD"]);
    const { env, mark } = slowGit(pd, { wait: true });
    const run = landInBackground(pd, "beta", env);
    await until(`${mark}.started`);
    process.kill(-run.pid, "SIGINT");
    const ended = await run.ended;
    expect(ended.signal === "SIGINT" || ended.code === 130, JSON.stringify(ended)).toBe(true);
    expect(git(pd, ["rev-parse", "HEAD"])).toBe(head);
    expect(theirs(pd, paths)).toBe(before);
  });

  test.skipIf(!POSIX)("AI-DLC killed outright while git merges: every change of yours is still on disk", async () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    const paths = stage(pd, ["notes", "hunk", "deletion", "rename"], "beta");
    const files = onDisk(pd, paths);
    const { env, mark } = slowGit(pd, { wait: true });
    const run = landInBackground(pd, "beta", env);
    await until(`${mark}.started`);
    process.kill(run.pid, "SIGKILL");
    await run.ended;
    await until(`${mark}.done`);
    expect(onDisk(pd, paths)).toBe(files);
  });
});

describe("another program holds the index when your files go back", () => {
  test.skipIf(!POSIX)("the Unit lands, and you are told once that your files are no longer staged, every change still in them", () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    const paths = stage(pd, ["notes", "readme"], "beta");
    const files = onDisk(pd, paths);
    const { env } = slowGit(pd, { lock: true });
    const r = land(pd, "beta", "squash", env);
    renameSync(join(pd, ".git", "index.lock"), join(pd, ".git", "index.lock.held"));
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(landed(pd)).toEqual(["src/beta.ts"]);
    const said = (notices(r) ?? []).filter((line) => line.startsWith("To bring in Unit beta's changes"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(
      "To bring in Unit beta's changes I had to unstage README.md and notes.md for a moment, and afterwards git would not let me stage them again, so they are no longer staged. " +
        `Nothing you changed is lost. Stage them again with \`git add -- README.md notes.md\` in ${pd} as soon as git lets you. Git said: `,
    );
    // Their files are not charged to their hooks.
    expect((notices(r) ?? []).filter((line) => line.includes("hooks"))).toEqual([]);
    expect(raw(pd, ["diff-index", "--cached", "--name-only", "HEAD", "--", ...paths]).out).toBe("");
    expect(onDisk(pd, paths)).toBe(files);
  });

  test.skipIf(!POSIX)("a file you changed again after staging it: the step it names stages that exact version again", () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    writeFileSync(join(pd, "README.md"), "seed, staged version\n");
    git(pd, ["add", "README.md"]);
    writeFileSync(join(pd, "README.md"), "seed, edited again after staging\n");
    const paths = [...stage(pd, ["notes"], "beta"), "README.md"].sort();
    const before = theirs(pd, paths);
    const { env } = slowGit(pd, { lock: true });
    const r = land(pd, "beta", "squash", env);
    renameSync(join(pd, ".git", "index.lock"), join(pd, ".git", "index.lock.held"));
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    const said = (notices(r) ?? []).find((line) => line.startsWith("To bring in Unit beta's changes"))!;
    expect(said).toContain(`Every change in notes.md is still on disk: stage it again with \`git add -- notes.md\` in ${pd} as soon as git lets you.`);
    expect(said).toContain("README.md is untouched too, but it is not the same as the version you staged, so `git add` would stage the file as it is now; to stage the version you had staged instead, without changing the file, run `git update-index --add --cacheinfo 100644 ");
    const spans = [...said.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    for (const span of spans.filter((step) => step.startsWith("git add -- ") || step.startsWith("git update-index "))) git(pd, span.split(" ").slice(1));
    expect(theirs(pd, paths)).toBe(before);
  });

  test.skipIf(!POSIX)("the landing clashes instead: the stop says it too, and to stage them again once the Unit is in or left out", () => {
    const pd = built({ shared: true });
    expect(land(pd, "alpha").code).toBe(0);
    const paths = stage(pd, ["notes"], "beta");
    const { env } = slowGit(pd, { lock: true });
    const r = land(pd, "beta", "squash", env);
    renameSync(join(pd, ".git", "index.lock"), join(pd, ".git", "index.lock.held"));
    expect(r.code).toBe(1);
    const clash = JSON.parse(r.out) as Notices;
    expect(clash.status).toBe("conflict");
    expect(clash.next).toContain(
      "To bring in Unit beta's changes I had to unstage notes.md for a moment, and afterwards git would not let me stage it again, so it is no longer staged. " +
        `Nothing you changed is lost. Stage it again with \`git add -- notes.md\` in ${pd}, but only after Unit beta's changes are in or you have left them out: ` +
        "staged sooner, your file would go into Unit beta's commit. Git said: ",
    );
    // Their files are not staged at this stop, so the drop is main's own step.
    expect(clash.next).not.toContain("git restore --staged");
    expect(clash.next).toContain(`To drop the landing instead: \`git reset --merge\` in ${pd}.`);
    expect(readFileSync(join(pd, paths[0]), "utf-8")).toBe("my notes\n");
  });
});

describe("another program holds the index, and your hook changed a file of the Unit's", () => {
  const formatter = `for f in $(git diff --cached --name-only -- 'src/*.ts'); do echo '// formatted' >> "$f"; git add -- "$f"; done`;

  test.skipIf(!POSIX)("once it has landed: the notice names that file too, and its git add keeps the hook's change", () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    hook(pd, [formatter]);
    stage(pd, ["notes"], "beta");
    const { env } = slowGit(pd, { lock: true });
    const r = land(pd, "beta", "squash", env);
    renameSync(join(pd, ".git", "index.lock"), join(pd, ".git", "index.lock.held"));
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(git(pd, ["show", "HEAD:src/beta.ts"])).toBe("export const beta = 3;\n// formatted");
    const said = (notices(r) ?? []).find((line) => line.startsWith("To bring in Unit beta's changes"))!;
    expect(said).toContain(
      "Your hook changed src/beta.ts, Unit beta's own file, and git would not let me stage that change either: " +
        `stage it with \`git add -- src/beta.ts\` in ${pd} as soon as git lets you, or a plain commit of what is staged would undo your hook's change.`,
    );
    const spans = [...said.matchAll(/`([^`]+)`/g)].map((match) => match[1]).filter((step) => step.startsWith("git add -- "));
    for (const step of spans) git(pd, step.split(" ").slice(1));
    expect(raw(pd, ["status", "--porcelain=v1", "--", "src/beta.ts"]).out).toBe("");
  });

  test.skipIf(!POSIX)("when the hook then refuses: the stop's step names that file too", () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    hook(pd, [formatter, "echo 'lint: not today' >&2", "exit 1"]);
    stage(pd, ["notes"], "beta");
    const { env } = slowGit(pd, { lock: true });
    const r = land(pd, "beta", "squash", env);
    renameSync(join(pd, ".git", "index.lock"), join(pd, ".git", "index.lock.held"));
    expect(r.code).toBe(1);
    const next = (JSON.parse(r.out) as Notices).next!;
    expect(next).toContain(
      "Your hook changed src/beta.ts, Unit beta's own file, and git would not let me stage that change either: " +
        `stage it first with \`git add -- src/beta.ts\` in ${pd}, before Unit beta's changes go in or are left out, or they could go in without your hook's change.`,
    );
    // Staged first, the drop the stop names goes through and keeps their file.
    git(pd, ["add", "--", "src/beta.ts"]);
    git(pd, ["reset", "--merge"]);
    expect(readFileSync(join(pd, "notes.md"), "utf-8")).toBe("my notes\n");
  });

  test.skipIf(!POSIX)("with no hook changing a file, the notice says nothing of one", () => {
    const pd = built();
    expect(land(pd, "alpha").code).toBe(0);
    stage(pd, ["notes"], "beta");
    const { env } = slowGit(pd, { lock: true });
    const r = land(pd, "beta", "squash", env);
    renameSync(join(pd, ".git", "index.lock"), join(pd, ".git", "index.lock.held"));
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect((notices(r) ?? []).join(" ")).not.toContain("Your hook changed");
  });
});

describe("with nothing staged, the landing is what it was", () => {
  test("your hook sees the checkout's own index, and nothing of yours is set aside", () => {
    const pd = built();
    const saw = join(pd, ".git", "hook-saw");
    hook(pd, [`echo "$GIT_INDEX_FILE" >> "${saw}"`]);
    const trace = join(scratchDir("aidlc-test-trace-"), "git.trace");
    const temp = ownTemp();
    const r = land(pd, "alpha", "squash", { ...temp.env, GIT_TRACE: trace });
    expect(r.code, `${r.out}\n${r.err}`).toBe(0);
    expect(readFileSync(saw, "utf-8")).toBe(".git/index\n");
    expect(readFileSync(trace, "utf-8")).not.toContain("update-index");
    expect(landed(pd)).toEqual(["src/alpha.ts"]);
    expect(temp.left().filter((name) => name.startsWith("aidlc-landing-index-"))).toEqual([]);
  });
});
