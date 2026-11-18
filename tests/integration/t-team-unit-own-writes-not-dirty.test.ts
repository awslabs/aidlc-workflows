// covers: subcommand:aidlc-unit:publish, subcommand:aidlc-unit:land

// A checkout config never ran in (every fresh team clone) gets AI-DLC's part
// of .gitignore and AGENTS.md, a .gitattributes holding only its part (a file
// git does not track until the team commits it), and on opencode its entries
// in opencode.json, from the session-start hook (addRootBlocks). Publish and land used to refuse
// that tree as dirty, and agents then committed or stashed the files to get
// through. AI-DLC's own write no longer counts; a change of the person's still
// stops both with the same line as before, and neither commits nor stashes
// anything of theirs.

import { NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Bytes } from "../../dist/claude/.claude/tools/aidlc-distribution.ts";
import { addRootBlocks } from "../../dist/claude/.claude/tools/aidlc-includes.ts";
import { ensureCloneId } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { writeRunReport } from "../../dist/claude/.claude/tools/aidlc-run-report.ts";
import { intentUsageKey, ledgerPath } from "../../dist/claude/.claude/tools/aidlc-usage.ts";
import { REPO_ROOT, seededRecordDir, seededStateFile } from "../harness/fixtures.ts";
import {
  UNIT,
  approveMerge,
  builtOnce,
  cleanupTempDirs,
  cleanupWorlds,
  gateAndLand,
  git,
  makeSeed,
  prepareCandidate,
  runMergeTool,
} from "../harness/team-unit-merge.ts";

setDefaultTimeout(NATIVE_MULTI_WORKTREE_CASE_TIMEOUT_MS);

afterEach(cleanupTempDirs);
afterAll(cleanupWorlds);

const PUBLISH_REFUSAL = "Unit publication requires a clean tracked worktree; commit the candidate first.";
const TEAM_AGENTS = "# Team notes\n\nRun the tests before every push.\n";
const TEAM_OPENCODE = '{\n  "$schema": "https://opencode.ai/config.json",\n  "model": "team/model"\n}\n';

type Runtime = "copilot" | "opencode";
const ROOT_FILES: Record<Runtime, string[]> = {
  copilot: [".gitattributes", ".gitignore", "AGENTS.md"],
  opencode: [".gitattributes", ".gitignore", "AGENTS.md", "opencode.json"],
};
// The root files the team committed: the seed holds no .gitattributes, so the
// session start creates it and git has no copy of it to write again.
const committedRootFiles = (runtime: Runtime): string[] =>
  ROOT_FILES[runtime].filter((path) => path !== ".gitattributes");

type Seed = { seed: string; remote: string };
// The AGENTS.md the team committed, and whether the projection lists it as a
// file an earlier release shipped whole (the session start then adopts it).
type Agents = { text: string; recorded?: boolean };

// Each seed below is built once per variant, and each case gets its own copy.
const builtSeeds = new Map<string, () => Seed>();
function once<W extends Seed>(key: string, build: () => W): W {
  if (!builtSeeds.has(key)) builtSeeds.set(key, builtOnce(build));
  return (builtSeeds.get(key) as () => W)();
}

function seedWithRuntime(runtime: Runtime = "copilot", teamFiles = true, agents: Agents = { text: TEAM_AGENTS }): Seed {
  return once(`seed ${JSON.stringify([runtime, teamFiles, agents])}`, () => buildSeed(runtime, teamFiles, agents));
}

/** The seed with alpha claimed, worked and published by team-a, and the checkout it was worked in. */
function alphaPublished(
  runtime: Runtime = "copilot",
  teamFiles = true,
  agents: Agents = { text: TEAM_AGENTS },
): Seed & { checkout: string } {
  return once(`alpha ${JSON.stringify([runtime, teamFiles, agents])}`, () => {
    const made = seedWithRuntime(runtime, teamFiles, agents);
    return { ...made, checkout: prepareCandidate(made.remote, "alpha", "team-a").checkout };
  });
}

// The team committed AI-DLC's copy runtime (its projection data and the parts
// it ships for the root files) and its own AGENTS.md (and opencode.json), but
// never AI-DLC's part of them: no config ran in any checkout.
function buildSeed(runtime: Runtime, teamFiles: boolean, agents: Agents): Seed {
  const { seed, remote } = makeSeed();
  const shipped = join(REPO_ROOT, "dist", runtime, ".aidlc", "tools", "data");
  const data = join(seed, ".aidlc", "tools", "data");
  mkdirSync(data, { recursive: true });
  for (const name of ["aidlc-stamp.json", "harness.json", "aidlc-projection.json", "root-blocks"]) {
    cpSync(join(shipped, name), join(data, name), { recursive: true });
  }
  if (agents.recorded) {
    const descriptorPath = join(data, "aidlc-projection.json");
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
    descriptor.rootIntegrations.find((integration: { path: string }) => integration.path === "AGENTS.md")
      .legacySignatures.wholeFileHashes.push(sha256Bytes(agents.text));
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`);
  }
  if (teamFiles) {
    writeFileSync(join(seed, "AGENTS.md"), agents.text);
    if (runtime === "opencode") writeFileSync(join(seed, "opencode.json"), TEAM_OPENCODE);
  }
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "-m", "team runtime"]);
  git(seed, ["push", "origin", "main"]);
  return { seed, remote };
}

// What the session-start hook writes when a chat opens in the checkout.
function sessionStarts(checkout: string, runtime: Runtime = "copilot"): void {
  expect(addRootBlocks(checkout).sort()).toEqual(ROOT_FILES[runtime]);
}

function bytes(checkout: string, path: string): string | null {
  const file = join(checkout, path);
  return existsSync(file) ? readFileSync(file, "utf-8") : null;
}

function snapshot(checkout: string, paths: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(paths.map((path) => [path, bytes(checkout, path)]));
}

function stashes(checkout: string): string {
  return git(checkout, ["stash", "list"]);
}

function appendLine(checkout: string, path: string, line: string): void {
  writeFileSync(join(checkout, path), `${readFileSync(join(checkout, path), "utf-8")}${line}\n`);
}

describe("publish and land are not stopped by AI-DLC's own part of the root files", () => {
  for (const runtime of ["copilot", "opencode"] as const) {
    test(`a team clone whose only uncommitted change is AI-DLC's part publishes, and the files stay as they are (${runtime})`, () => {
      const { remote } = seedWithRuntime(runtime);
      let before: { head: string; files: Record<string, string | null> } | null = null;
      const { checkout, candidateOid } = prepareCandidate(remote, "alpha", "team-a", {
        beforePublish: (clone) => {
          sessionStarts(clone, runtime);
          before = { head: git(clone, ["rev-parse", "HEAD"]), files: snapshot(clone, ROOT_FILES[runtime]) };
        },
      });
      expect(before).not.toBeNull();
      expect(before!.files[".gitignore"]).toContain("# BEGIN AI-DLC:gitignore");
      expect(before!.files["AGENTS.md"]).toContain("<!-- BEGIN AI-DLC:agents -->");
      if (runtime === "opencode") expect(before!.files["opencode.json"]).toContain('"model": "team/model"');
      expect(git(checkout, ["rev-parse", "HEAD"])).toBe(before!.head);
      expect(snapshot(checkout, ROOT_FILES[runtime])).toEqual(before!.files);
      expect(stashes(checkout)).toBe("");
      // The candidate is the committed tree: the team's files without AI-DLC's part.
      for (const path of ROOT_FILES[runtime]) {
        expect(git(checkout, ["ls-tree", candidateOid, "--", path])).toBe(git(checkout, ["ls-tree", "HEAD", "--", path]));
      }
      expect(git(checkout, ["show", `${candidateOid}:.gitignore`])).not.toContain("BEGIN AI-DLC");
    });
  }

  test("a checkout that keeps CRLF line endings (core.autocrlf, as on Windows) publishes with AI-DLC's part in each root file", () => {
    const { remote } = seedWithRuntime("opencode");
    let before: Record<string, string | null> = {};
    prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => {
        // Git writes the files again in the line endings the checkout keeps.
        git(clone, ["config", "core.autocrlf", "true"]);
        for (const path of committedRootFiles("opencode")) rmSync(join(clone, path));
        git(clone, ["checkout", "--", ...committedRootFiles("opencode")]);
        expect(git(clone, ["status", "--porcelain"])).toBe("");
        sessionStarts(clone, "opencode");
        before = snapshot(clone, ROOT_FILES.opencode);
        for (const path of committedRootFiles("opencode")) expect(before[path]).toContain("\r\n");
      },
    });
    expect(Object.keys(before)).toEqual(ROOT_FILES.opencode);
  });

  for (const [name, runtime, change] of [
    ["a line of the person's own in .gitignore", "copilot", (checkout: string) => {
      appendLine(checkout, ".gitignore", "coverage/");
    }],
    ["the person's own words in AGENTS.md", "copilot", (checkout: string) => {
      const agents = readFileSync(join(checkout, "AGENTS.md"), "utf-8");
      writeFileSync(join(checkout, "AGENTS.md"), agents.replace("every push", "every commit"));
    }],
    ["the person's own words inside AI-DLC's part of AGENTS.md", "copilot", (checkout: string) => {
      const agents = readFileSync(join(checkout, "AGENTS.md"), "utf-8");
      writeFileSync(join(checkout, "AGENTS.md"), agents.replace("<!-- END AI-DLC:agents -->", "Our own rule.\n<!-- END AI-DLC:agents -->"));
    }],
    ["AI-DLC's part staged with git add", "copilot", (checkout: string) => {
      git(checkout, ["add", "--", "AGENTS.md"]);
    }],
    ["a second begin marker in AGENTS.md", "copilot", (checkout: string) => {
      appendLine(checkout, "AGENTS.md", "<!-- BEGIN AI-DLC:agents -->");
    }],
    ["the person's own key in opencode.json", "opencode", (checkout: string) => {
      const config = readFileSync(join(checkout, "opencode.json"), "utf-8");
      writeFileSync(join(checkout, "opencode.json"), config.replace("team/model", "team/other-model"));
    }],
    ["a source file", "copilot", (checkout: string) => {
      writeFileSync(join(checkout, "src", "shared.ts"), 'export const left = "changed";\n');
    }],
    ["the workflow state", "copilot", (checkout: string) => {
      writeFileSync(seededStateFile(checkout), `${readFileSync(seededStateFile(checkout), "utf-8")}\n`);
    }],
  ] as const) {
    test(`beside AI-DLC's part, ${name} still stops publish with the same line`, () => {
      const { checkout } = alphaPublished(runtime);
      sessionStarts(checkout, runtime);
      change(checkout);
      const status = git(checkout, ["status", "--porcelain"]);
      const head = git(checkout, ["rev-parse", "HEAD"]);
      const published = runMergeTool(UNIT, ["publish", "alpha"], checkout);
      expect(published.status).not.toBe(0);
      expect(published.out).toContain(PUBLISH_REFUSAL);
      expect(git(checkout, ["rev-parse", "HEAD"])).toBe(head);
      expect(git(checkout, ["status", "--porcelain"])).toBe(status);
      expect(stashes(checkout)).toBe("");
    });
  }

  for (const [runtime, teamFiles] of [["copilot", true], ["copilot", false], ["opencode", true]] as const) {
    test(`landing from a checkout whose session wrote AI-DLC's part lands, and the part stays uncommitted (${runtime}, ${teamFiles ? "the team's" : "no"} AGENTS.md)`, () => {
      const { seed } = alphaPublished(runtime, teamFiles);
      sessionStarts(seed, runtime);
      const files = snapshot(seed, ROOT_FILES[runtime]);
      const head = git(seed, ["rev-parse", "HEAD"]);
      gateAndLand(seed, "alpha");
      expect(snapshot(seed, ROOT_FILES[runtime])).toEqual(files);
      // Neither the checkpoint nor the merge took them.
      expect(git(seed, ["diff", "--name-only", head, "HEAD", "--", ...ROOT_FILES[runtime]])).toBe("");
      expect(git(seed, ["status", "--porcelain", "--untracked-files=all", "--", ...ROOT_FILES[runtime]])
        .split("\n").length).toBe(ROOT_FILES[runtime].length);
      expect(stashes(seed)).toBe("");
    });
  }

  for (const [runtime, teamFiles] of [["copilot", true], ["copilot", false], ["opencode", true]] as const) {
    test(`a Unit that carries AI-DLC's part lands over the same part in the landing checkout (${runtime}, ${teamFiles ? "the team's" : "no"} AGENTS.md)`, () => {
      const { seed, remote } = seedWithRuntime(runtime, teamFiles);
      // The team committed AI-DLC's part on its own, after the Unit's work.
      const { checkout, candidateOid } = prepareCandidate(remote, "alpha", "team-a", {
        beforePublish: (clone) => {
          sessionStarts(clone, runtime);
          git(clone, ["add", "--", ...ROOT_FILES[runtime]]);
          git(clone, ["commit", "-m", "AI-DLC's part of the root files"]);
        },
      });
      expect(git(checkout, ["show", `${candidateOid}:.gitignore`])).toContain("# BEGIN AI-DLC:gitignore");
      sessionStarts(seed, runtime);
      if (!teamFiles) expect(git(seed, ["ls-files", "--", "AGENTS.md"])).toBe("");
      gateAndLand(seed, "alpha");
      for (const path of ROOT_FILES[runtime]) {
        expect(git(seed, ["hash-object", "--", path])).toBe(git(seed, ["rev-parse", `${candidateOid}:${path}`]));
      }
      expect(git(seed, ["status", "--porcelain", "--untracked-files=all", "--", ...ROOT_FILES[runtime]])).toBe("");
      expect(stashes(seed)).toBe("");
    });
  }

  test("a Unit that changes the team's part of .gitignore lands, and AI-DLC's part in the landing checkout stays", () => {
    const { seed, remote } = seedWithRuntime();
    const { candidateOid } = prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => {
        appendLine(clone, ".gitignore", "coverage/");
        git(clone, ["commit", "-am", "ignore coverage"]);
      },
    });
    sessionStarts(seed);
    const part = bytes(seed, ".gitignore")!.slice(bytes(seed, ".gitignore")!.indexOf("# BEGIN AI-DLC:gitignore"));
    gateAndLand(seed, "alpha");
    const gitignore = bytes(seed, ".gitignore")!;
    expect(gitignore.startsWith(git(seed, ["show", `${candidateOid}:.gitignore`]))).toBe(true);
    expect(gitignore).toContain("coverage/");
    expect(gitignore.endsWith(part)).toBe(true);
    expect(git(seed, ["diff", "--name-only"])).toBe(".gitignore\nAGENTS.md");
    // AI-DLC's local files stay ignored after the landing: the finalize step met none of them. The one
    // file git does not track is the .gitattributes the session start created, until the team commits it.
    expect(git(seed, ["ls-files", "--others", "--exclude-standard"])).toBe(".gitattributes");
    expect(stashes(seed)).toBe("");
  });

  test("when the landing stops and rolls back, AI-DLC's part set aside comes back as it was", () => {
    const { seed, remote } = seedWithRuntime();
    prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => {
        sessionStarts(clone);
        git(clone, ["add", "--", ".gitignore", "AGENTS.md"]);
        git(clone, ["commit", "-m", "AI-DLC's part of the root files"]);
      },
    });
    sessionStarts(seed);
    // The file's bytes here differ from the Unit's copy (one more newline after
    // AI-DLC's part), so only a put-back of these bytes keeps them.
    appendLine(seed, "AGENTS.md", "");
    const files = snapshot(seed, ROOT_FILES.copilot);
    approveMerge(seed, "alpha");
    const hook = join(seed, ".git", "hooks", "pre-commit");
    writeFileSync(hook, '#!/bin/sh\n[ -f "$(git rev-parse --git-dir)/MERGE_HEAD" ] && exit 1\nexit 0\n');
    chmodSync(hook, 0o755);
    const head = git(seed, ["rev-parse", "HEAD"]);
    const refused = runMergeTool(UNIT, ["land", "alpha"], seed);
    expect(refused.status).not.toBe(0);
    expect(git(seed, ["rev-parse", "HEAD"])).toBe(head);
    expect(snapshot(seed, ROOT_FILES.copilot)).toEqual(files);
    expect(stashes(seed)).toBe("");
    rmSync(hook);
    const landed = runMergeTool(UNIT, ["land", "alpha"], seed);
    expect(landed.status, landed.out).toBe(0);
  });

  test("AI-DLC's part the person staged with git add still stops landing with the same line, and stays staged", () => {
    const { seed } = alphaPublished();
    sessionStarts(seed);
    git(seed, ["add", "--", "AGENTS.md"]);
    approveMerge(seed, "alpha");
    const head = git(seed, ["rev-parse", "HEAD"]);
    const staged = git(seed, ["diff", "--cached", "--name-only"]);
    const landed = runMergeTool(UNIT, ["land", "alpha"], seed);
    expect(landed.status).not.toBe(0);
    expect(landed.out).toContain("Unit landing requires a clean source worktree; commit or stash: AGENTS.md.");
    expect(git(seed, ["rev-parse", "HEAD"])).toBe(head);
    expect(git(seed, ["diff", "--cached", "--name-only"])).toBe(staged);
    expect(stashes(seed)).toBe("");
  });

  test("beside AI-DLC's part, a line of the person's own in .gitignore still stops landing with the same line", () => {
    const { seed } = alphaPublished();
    sessionStarts(seed);
    appendLine(seed, ".gitignore", "coverage/");
    approveMerge(seed, "alpha");
    const gitignore = bytes(seed, ".gitignore");
    const head = git(seed, ["rev-parse", "HEAD"]);
    const landed = runMergeTool(UNIT, ["land", "alpha"], seed);
    expect(landed.status).not.toBe(0);
    expect(landed.out).toContain("Unit landing requires a clean source worktree; commit or stash: .gitignore.");
    expect(git(seed, ["rev-parse", "HEAD"])).toBe(head);
    expect(bytes(seed, ".gitignore")).toBe(gitignore);
    expect(stashes(seed)).toBe("");
  });
  // An unmarked AGENTS.md a release shipped whole (an earlier release's, or the
  // dev projection's, which carries the lines an earlier release did) is taken
  // over by the session start as AI-DLC's part: it wraps it in its markers with
  // the current text. That write is AI-DLC's own too.
  const EARLIER_AGENTS = "# AI-DLC\n\nThis project uses AI-DLC. An earlier release's guide, committed whole.\n";
  const adopted = (): Array<[string, { text: string; recorded?: boolean }]> => [
    ["the dev projection's AGENTS.md", { text: readFileSync(join(REPO_ROOT, "dist", "copilot", "AGENTS.md"), "utf-8") }],
    ["an earlier release's AGENTS.md", { text: EARLIER_AGENTS, recorded: true }],
  ];
  for (const [name, agents] of adopted()) {
    test(`a team clone whose session start adopted ${name} publishes, and the file stays as it is`, () => {
      const { remote } = seedWithRuntime("copilot", true, agents);
      let before: Record<string, string | null> = {};
      const { checkout } = prepareCandidate(remote, "alpha", "team-a", {
        beforePublish: (clone) => {
          sessionStarts(clone);
          before = snapshot(clone, ROOT_FILES.copilot);
        },
      });
      expect(before["AGENTS.md"]?.startsWith("<!-- BEGIN AI-DLC:agents -->")).toBe(true);
      expect(snapshot(checkout, ROOT_FILES.copilot)).toEqual(before);
      expect(stashes(checkout)).toBe("");
    });

    test(`landing from a checkout whose session start adopted ${name} lands, and the file stays uncommitted`, () => {
      const { seed } = alphaPublished("copilot", true, agents);
      sessionStarts(seed);
      const files = snapshot(seed, ROOT_FILES.copilot);
      const head = git(seed, ["rev-parse", "HEAD"]);
      gateAndLand(seed, "alpha");
      expect(snapshot(seed, ROOT_FILES.copilot)).toEqual(files);
      expect(git(seed, ["diff", "--name-only", head, "HEAD", "--", ...ROOT_FILES.copilot])).toBe("");
      expect(stashes(seed)).toBe("");
    });
  }

  test("a Unit that carries the adopted AGENTS.md lands over the same adoption in the landing checkout", () => {
    const { seed, remote } = seedWithRuntime("copilot", true, { text: EARLIER_AGENTS, recorded: true });
    const { candidateOid } = prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => {
        sessionStarts(clone);
        git(clone, ["add", "--", ...ROOT_FILES.copilot]);
        git(clone, ["commit", "-m", "AI-DLC's part of the root files"]);
      },
    });
    sessionStarts(seed);
    gateAndLand(seed, "alpha");
    for (const path of ROOT_FILES.copilot) {
      expect(git(seed, ["hash-object", "--", path])).toBe(git(seed, ["rev-parse", `${candidateOid}:${path}`]));
    }
    expect(git(seed, ["status", "--porcelain", "--", ...ROOT_FILES.copilot])).toBe("");
    expect(stashes(seed)).toBe("");
  });

  test("a checkout that keeps CRLF line endings (core.autocrlf) publishes with the adopted AGENTS.md", () => {
    const { remote } = seedWithRuntime("copilot", true, { text: EARLIER_AGENTS, recorded: true });
    let before: Record<string, string | null> = {};
    prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => {
        git(clone, ["config", "core.autocrlf", "true"]);
        for (const path of committedRootFiles("copilot")) rmSync(join(clone, path));
        git(clone, ["checkout", "--", ...committedRootFiles("copilot")]);
        sessionStarts(clone);
        before = snapshot(clone, ROOT_FILES.copilot);
        expect(before["AGENTS.md"]).toContain("<!-- BEGIN AI-DLC:agents -->\r\n");
      },
    });
    expect(Object.keys(before)).toEqual(ROOT_FILES.copilot);
  });

  test("beside an adopted AGENTS.md, a line of the person's own still stops publish with the same line", () => {
    const { checkout } = alphaPublished("copilot", true, { text: EARLIER_AGENTS, recorded: true });
    sessionStarts(checkout);
    appendLine(checkout, "AGENTS.md", "Our own rule.");
    const head = git(checkout, ["rev-parse", "HEAD"]);
    const published = runMergeTool(UNIT, ["publish", "alpha"], checkout);
    expect(published.status).not.toBe(0);
    expect(published.out).toContain(PUBLISH_REFUSAL);
    expect(git(checkout, ["rev-parse", "HEAD"])).toBe(head);
    expect(stashes(checkout)).toBe("");
  });

});

describe("the run reports and the usage share are AI-DLC's own writes in the record", () => {
  const REPORT = "# Run report\n\nplaceholder\n";
  const SHARE = '{"schemaVersion":1,"workflowKey":"placeholder"}\n';
  function writeRecordFiles(checkout: string, suffix = "", stem?: string): void {
    const paths = recordPaths(checkout, stem);
    for (const path of [paths.report, paths.share]) mkdirSync(join(checkout, path, ".."), { recursive: true });
    writeFileSync(join(checkout, paths.whole), `${REPORT}${suffix}`);
    writeFileSync(join(checkout, paths.report), `${REPORT}${suffix}`);
    writeFileSync(join(checkout, paths.share), `${SHARE}${suffix}`);
  }

  // No session ran here, so .gitignore has no AI-DLC part yet and the
  // whole-run report is not ignored: it must still stay as it is.
  test("landing from a checkout that just wrote all three lands; the checkpoint commits this clone's report and share, never the whole-run report", () => {
    const { seed } = alphaPublished();
    writeRecordFiles(seed);
    const { whole, report, share } = recordPaths(seed);
    gateAndLand(seed, "alpha");
    expect(git(seed, ["status", "--porcelain", "--untracked-files=all", "--", report, share])).toBe("");
    expect(git(seed, ["show", `HEAD:${report}`])).toBe(REPORT.trimEnd());
    expect(git(seed, ["show", `HEAD:${share}`])).toBe(SHARE.trimEnd());
    expect(git(seed, ["ls-files", "--", whole])).toBe("");
    expect(bytes(seed, whole)).toBe(REPORT);
    expect(stashes(seed)).toBe("");
  });

  test("with AI-DLC's part in .gitignore, the whole-run report is ignored and landing still lands", () => {
    const { seed } = alphaPublished();
    sessionStarts(seed);
    writeRecordFiles(seed);
    const { whole } = recordPaths(seed);
    expect(git(seed, ["check-ignore", "-q", "--", whole])).toBe("");
    gateAndLand(seed, "alpha");
    expect(git(seed, ["ls-files", "--", whole])).toBe("");
    expect(stashes(seed)).toBe("");
  });

  test("a Unit checkout whose committed report and usage share changed after the commit still publishes", () => {
    const { remote } = seedWithRuntime();
    let before: Record<string, string | null> = {};
    prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => {
        writeRecordFiles(clone);
        const { whole, report, share } = recordPaths(clone);
        git(clone, ["add", "--", report, share]);
        git(clone, ["commit", "-m", "this clone's run report"]);
        writeRecordFiles(clone, "rewritten\n");
        before = snapshot(clone, [whole, report, share]);
      },
    });
    expect(Object.values(before).every((text) => text?.endsWith("rewritten\n"))).toBe(true);
  });
});

// This checkout's own report and share, named for its clone id, or for
// another clone's id when `stem` is given.
function recordPaths(checkout: string, stem = ensureCloneId(checkout)): { whole: string; report: string; share: string } {
  const record = recordOf(checkout);
  return {
    whole: `${record}/run-report.md`,
    report: `${record}/run-report/${stem}.md`,
    share: `${record}/usage/${stem}.json`,
  };
}

function recordOf(checkout: string): string {
  return seededRecordDir(checkout).slice(checkout.length + 1).split("\\").join("/");
}

// What a session in the checkout books to the run: a ledger holding `credits`
// in all, then the run report, which writes this checkout's share and its own
// report first.
function bookAndReport(checkout: string, credits: number): void {
  const totals = { tokens: { input: 0, output: 0, cacheCreate5m: 0, cacheCreate1h: 0, cacheRead: 0 }, usd: 0, credits };
  const aggregate = {
    totals,
    byModel: {},
    byAgent: { "aidlc-developer-agent": totals },
    byStage: { "code-generation#1": { totals, byModel: {}, byAgent: { "aidlc-developer-agent": totals }, subAgents: {} } },
  };
  mkdirSync(join(ledgerPath(checkout), ".."), { recursive: true });
  writeFileSync(ledgerPath(checkout), JSON.stringify({
    schemaVersion: 4, cursors: {}, ...aggregate, workflows: { [intentUsageKey(checkout)]: { ...aggregate, sessions: {} } },
  }));
  writeRunReport(checkout);
}

describe("a Unit's cost reaches main with the Unit", () => {
  test("a Unit checkout's share and its own report are on main after the landing, named for the clone and the Unit", () => {
    const { seed, remote } = seedWithRuntime();
    const { checkout } = prepareCandidate(remote, "alpha", "team-a", {
      beforeCommit: (clone) => bookAndReport(clone, 2),
    });
    const stem = `${ensureCloneId(checkout)}-alpha`;
    const { report, share } = recordPaths(checkout, stem);
    gateAndLand(seed, "alpha");
    expect(git(seed, ["show", `HEAD:${share}`])).toBe(bytes(checkout, share)!.trimEnd());
    expect(git(seed, ["show", `HEAD:${report}`])).toBe(bytes(checkout, report)!.trimEnd());
    expect(bytes(seed, report)).toContain("this host's share of Unit alpha");
    expect(git(seed, ["status", "--porcelain", "--", share, report])).toBe("");
  });

  test("a share written after the Unit's commit is committed by publish and lands with the Unit", () => {
    const { seed, remote } = seedWithRuntime();
    const { checkout, candidateOid } = prepareCandidate(remote, "alpha", "team-a", {
      beforePublish: (clone) => bookAndReport(clone, 3),
    });
    const { whole, share } = recordPaths(checkout, `${ensureCloneId(checkout)}-alpha`);
    expect(git(checkout, ["show", `${candidateOid}:${share}`])).toBe(bytes(checkout, share)!.trimEnd());
    expect(git(checkout, ["status", "--porcelain", "--", share])).toBe("");
    // The whole-run report stays local.
    expect(git(checkout, ["ls-files", "--", whole])).toBe("");
    gateAndLand(seed, "alpha");
    expect(git(seed, ["show", `HEAD:${share}`])).toBe(bytes(checkout, share)!.trimEnd());
  });

  test("two Units landed from one checkout are two shares on main, and main's whole-run report sums both", () => {
    const { seed, remote } = seedWithRuntime();
    const { checkout } = prepareCandidate(remote, "alpha", "team-a", {
      beforeCommit: (clone) => bookAndReport(clone, 2),
    });
    gateAndLand(seed, "alpha");
    git(seed, ["push", "origin", "main"]);
    git(checkout, ["pull", "--ff-only", "origin", "main"]);
    // The same chat goes on into beta: the ledger is the clone's whole run.
    prepareCandidate(remote, "beta", "team-a", {
      checkout,
      beforeCommit: (clone) => bookAndReport(clone, 5),
    });
    gateAndLand(seed, "beta");
    const clone = ensureCloneId(checkout);
    const usage = `${recordOf(seed)}/usage`;
    expect(git(seed, ["ls-tree", "--name-only", "HEAD", `${usage}/`]).split("\n").sort())
      .toEqual([`${usage}/${clone}-alpha.json`, `${usage}/${clone}-beta.json`]);
    const credits = (name: string): number => JSON.parse(git(seed, ["show", `HEAD:${usage}/${name}`])).usage.totals.credits;
    expect(credits(`${clone}-alpha.json`)).toBe(2);
    expect(credits(`${clone}-beta.json`)).toBe(3);
    writeRunReport(seed);
    expect(bytes(seed, `${recordOf(seed)}/run-report.md`)).toContain("Cost: 5.0 credits");
  });

  test("another clone's share changed by hand in the landing checkout stops landing with the same line", () => {
    const { seed } = alphaPublished();
    const { share } = recordPaths(seed, "otherclone001");
    mkdirSync(join(seed, share, ".."), { recursive: true });
    writeFileSync(join(seed, share), SHARE_TEXT);
    git(seed, ["add", "--", share]);
    git(seed, ["commit", "-m", "another clone's share"]);
    writeFileSync(join(seed, share), SHARE_TEXT.replace("1", "2"));
    approveMerge(seed, "alpha");
    const head = git(seed, ["rev-parse", "HEAD"]);
    const landed = runMergeTool(UNIT, ["land", "alpha"], seed);
    expect(landed.status).not.toBe(0);
    expect(landed.out).toContain(`Unit landing requires a clean source worktree; commit or stash: ${share}.`);
    expect(git(seed, ["rev-parse", "HEAD"])).toBe(head);
    expect(stashes(seed)).toBe("");
  });

  test("another clone's report changed by hand in a Unit checkout stops publish with the same line", () => {
    const { checkout } = alphaPublished();
    const { report } = recordPaths(checkout, "otherclone001");
    mkdirSync(join(checkout, report, ".."), { recursive: true });
    writeFileSync(join(checkout, report), "# Run report\n");
    git(checkout, ["add", "--", report]);
    git(checkout, ["commit", "-m", "another clone's report"]);
    writeFileSync(join(checkout, report), "# Run report\n\nedited\n");
    const head = git(checkout, ["rev-parse", "HEAD"]);
    const published = runMergeTool(UNIT, ["publish", "alpha"], checkout);
    expect(published.status).not.toBe(0);
    expect(published.out).toContain(PUBLISH_REFUSAL);
    expect(git(checkout, ["rev-parse", "HEAD"])).toBe(head);
    expect(stashes(checkout)).toBe("");
  });
});

const SHARE_TEXT = '{"schemaVersion":1,"workflowKey":"placeholder","n":1}\n';
