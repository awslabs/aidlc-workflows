// covers: subcommand:aidlc-state:practices-promote, subcommand:aidlc-utility:space-create, function:ensureHeading
//
// Approve at Practices Discovery saves the approved practices into the space's
// team.md (five sections) and project.md (the Mandated and Forbidden rules). A
// space made by `space create` starts both files as one line, and a team may
// trim either by hand: the save adds the heading it writes under when the file
// lacks it, so the approval is recorded instead of failing on a heading. A link
// on the way to either file, or a hardlinked file, stops the save before it
// reads or writes either one (#4379).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, resetAidlcEnv, seedAidlcMemory, seededAuditShard, seededRecordDir,
  seededStateFile, seedWorkspaceShell,
} from "../harness/fixtures.ts";
import { placeRulesBlock, renderRulesBlock, stripRulesBlock } from "../../dist/claude/.claude/tools/aidlc-plugin.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();
const created: string[] = [];
afterEach(() => {
  while (created.length > 0) cleanupTestProject(created.pop());
});

const BUN = process.execPath;
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const STATE = join(AIDLC_SRC, "tools", "aidlc-state.ts");
const UTILITY = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const SPACE = "mobile-svc";
// The state file's stage-row separator.
const STAGE_SEP = "\u2014";
const DATE = / \(affirmed \d{4}-\d{2}-\d{2}\)/g;

const TEAM_PRACTICES = `# Team Practices

## Way of Working

Trunk-based, branches live a day.

## Walking Skeleton

No walking skeleton: the pipeline exists.

## Testing Posture

- **Methodology**: test-after
- **Ordering**: tests follow the code in the same change.

## Deployment

Weekly, through the GitHub Actions pipeline.

## Code Style

Biome formats every file.
`;

const DISCOVERED_RULES = `# Discovered Rules

## Mandated

- ALWAYS validate request bodies with zod

## Forbidden

- NEVER log the text of a note
`;

// What the save leaves in a space's one-line team.md: the five sections in
// order, one blank line between them, one newline at the end.
const SAVED_SECTIONS = `## Way of Working

Trunk-based, branches live a day.

## Walking Skeleton

No walking skeleton: the pipeline exists.

## Testing Posture

- **Methodology**: test-after
- **Ordering**: tests follow the code in the same change.

## Deployment

Weekly, through the GitHub Actions pipeline.

## Code Style

Biome formats every file.
`;

function run(proj: string, args: string[]): { status: number | null; out: string } {
  const r = spawnSync(BUN, args, {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: proj,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function memoryOf(proj: string, space: string): string {
  return join(proj, "aidlc", "spaces", space, "memory");
}

// A lead-only Practices Discovery in progress in `space`, its drafts written.
function practicesInProgress(proj: string, space: string, teamPractices = TEAM_PRACTICES): string {
  writeFileSync(seededStateFile(proj, space), `# AI-DLC State Tracking

## Project Information
- **Project**: practices save test
- **Project Type**: Greenfield
- **Scope**: enterprise
- **Collaborators**: off (set by you)
- **State Version**: 8
- **Practices Affirmed Timestamp**:

## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard

## Stage Progress

### INCEPTION PHASE
- [S] reverse-engineering ${STAGE_SEP} SKIP
- [-] practices-discovery ${STAGE_SEP} EXECUTE
- [ ] requirements-analysis ${STAGE_SEP} EXECUTE

## Current Status
- **Current Stage**: practices-discovery
- **Lifecycle Phase**: INCEPTION
- **Status**: In Progress
`);
  const shard = seededAuditShard(proj, space);
  mkdirSync(dirname(shard), { recursive: true });
  writeFileSync(shard, [
    "", "## STAGE_STARTED", "**Timestamp**: 2026-07-17T14:01:00Z", "**Event**: STAGE_STARTED",
    "**Stage**: practices-discovery", "**Agent**: aidlc-pipeline-deploy-agent", "", "---", "",
  ].join("\n"), { flag: "a" });
  const draftDir = join(seededRecordDir(proj, space), "inception", "practices-discovery");
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, "team-practices.md"), teamPractices);
  writeFileSync(join(draftDir, "discovered-rules.md"), DISCOVERED_RULES);
  return draftDir;
}

// A project whose team works in a space made by `space create`, at Practices
// Discovery's gate.
function newSpaceProject(): { proj: string; draftDir: string } {
  const proj = createTestProject();
  created.push(proj);
  seedAidlcMemory(proj);
  const made = run(proj, [UTILITY, "space-create", SPACE, "--project-dir", proj]);
  expect(made.status, made.out).toBe(0);
  seedWorkspaceShell(proj, SPACE);
  return { proj, draftDir: practicesInProgress(proj, SPACE) };
}

function openGate(proj: string): void {
  const r = run(proj, [ORCH, "report", "--stage", "practices-discovery", "--result", "awaiting-approval", "--project-dir", proj]);
  const reply = JSON.parse(r.out.trim().split("\n").pop() ?? "{}");
  expect(reply.kind, r.out).toBe("print");
}

function promote(proj: string, draftDir: string): { status: number | null; out: string } {
  return run(proj, [
    STATE, "practices-promote",
    "--team-practices", join(draftDir, "team-practices.md"),
    "--discovered-rules", join(draftDir, "discovered-rules.md"),
    "--affirming-user", "the person", "--project-dir", proj,
  ]);
}

function files(proj: string, space: string): { team: string; project: string } {
  return {
    team: readFileSync(join(memoryOf(proj, space), "team.md"), "utf-8"),
    project: readFileSync(join(memoryOf(proj, space), "project.md"), "utf-8"),
  };
}

describe("Practices Discovery's save in a space made by space create", () => {
  test("Approve saves the practices and the rules, and the approval is recorded", () => {
    const { proj, draftDir } = newSpaceProject();
    const defaultBefore = files(proj, "default");
    expect(files(proj, SPACE)).toEqual({ team: "# Team practices\n", project: "# Project overrides\n" });

    openGate(proj);
    const saved = promote(proj, draftDir);
    expect(saved.status, saved.out).toBe(0);
    expect(saved.out).toContain('"emitted":"PRACTICES_AFFIRMED"');

    const after = files(proj, SPACE);
    expect(after.team).toBe(`# Team practices\n\n${SAVED_SECTIONS}`);
    expect(after.project.replace(DATE, "")).toBe(
      "# Project overrides\n\n## Mandated\n- ALWAYS validate request bodies with zod\n\n" +
        "## Forbidden\n- NEVER log the text of a note\n",
    );
    expect(after.project.match(DATE)?.length).toBe(2);
    expect(files(proj, "default")).toEqual(defaultBefore);

    const approved = run(proj, [
      ORCH, "report", "--stage", "practices-discovery", "--result", "approved", "--user-input", "Approve",
      "--project-dir", proj,
    ]);
    const reply = JSON.parse(approved.out.trim().split("\n").pop() ?? "{}");
    expect(reply.kind, approved.out).toBe("done");
    expect(readFileSync(seededStateFile(proj, SPACE), "utf-8")).toContain(`- [x] practices-discovery ${STAGE_SEP} EXECUTE`);

    // The same save again writes the same bytes.
    const again = promote(proj, draftDir);
    expect(again.status, again.out).toBe(0);
    expect(files(proj, SPACE)).toEqual(after);
  });

  test("a section the draft leaves out adds no heading", () => {
    const { proj, draftDir } = newSpaceProject();
    writeFileSync(join(draftDir, "team-practices.md"),
      "# Team Practices\n\n## Way of Working\n\nTrunk-based.\n\n## Code Style\n\nBiome.\n");
    const saved = promote(proj, draftDir);
    expect(saved.status, saved.out).toBe(0);
    expect(files(proj, SPACE).team).toBe("# Team practices\n\n## Way of Working\n\nTrunk-based.\n\n## Code Style\n\nBiome.\n");
  });

  test("a plugin's rules section in the new space's team.md stays whole, and the sections land outside it", () => {
    const { proj, draftDir } = newSpaceProject();
    const team = join(memoryOf(proj, SPACE), "team.md");
    // As space create leaves team.md when a plugin's rules are on in the space it copies from.
    const block = renderRulesBlock("test-pro", "- Every Unit ships tests that fail before the code exists.\n");
    writeFileSync(team, placeRulesBlock("# Team practices\n", "test-pro", block));
    const saved = promote(proj, draftDir);
    expect(saved.status, saved.out).toBe(0);
    const after = readFileSync(team, "utf-8");
    expect(after).toContain(block);
    expect(after.indexOf("## Way of Working")).toBeGreaterThan(after.indexOf(block) + block.length - 1);
    expect(stripRulesBlock(after, "test-pro")).toBe(`# Team practices\n\n${SAVED_SECTIONS}`);
  });

  test("a stub with Windows line endings saves and keeps them", () => {
    const { proj, draftDir } = newSpaceProject();
    writeFileSync(join(memoryOf(proj, SPACE), "team.md"), "# Team practices\r\n");
    writeFileSync(join(memoryOf(proj, SPACE), "project.md"), "# Project overrides\r\n");
    const saved = promote(proj, draftDir);
    expect(saved.status, saved.out).toBe(0);
    const after = files(proj, SPACE);
    expect(after.team).toBe(crlf(`# Team practices\n\n${SAVED_SECTIONS}`));
    expect(after.project.replace(DATE, "")).toBe(crlf(
      "# Project overrides\n\n## Mandated\n- ALWAYS validate request bodies with zod\n\n" +
        "## Forbidden\n- NEVER log the text of a note\n",
    ));
  });
});

const crlf = (text: string): string => text.replaceAll("\n", "\r\n");

describe("Practices Discovery's save across line endings", () => {
  test("drafts with Windows line endings save the same text as Unix ones, with no blank line added under a heading", () => {
    const { proj, draftDir } = newSpaceProject();
    writeFileSync(join(draftDir, "team-practices.md"), crlf(TEAM_PRACTICES));
    writeFileSync(join(draftDir, "discovered-rules.md"), crlf(DISCOVERED_RULES));
    const saved = promote(proj, draftDir);
    expect(saved.status, saved.out).toBe(0);
    const after = files(proj, SPACE);
    expect(after.team).toBe(`# Team practices\n\n${SAVED_SECTIONS}`);
    expect(after.project.replace(DATE, "")).toBe(
      "# Project overrides\n\n## Mandated\n- ALWAYS validate request bodies with zod\n\n" +
        "## Forbidden\n- NEVER log the text of a note\n",
    );
  });

  test("a team.md and project.md with Windows line endings get the same text and keep their line endings", () => {
    const saveOn = (lineEnding: (text: string) => string): { team: string; project: string } => {
      const proj = createTestProject();
      created.push(proj);
      seedAidlcMemory(proj);
      for (const name of ["team.md", "project.md"]) {
        const path = join(memoryOf(proj, "default"), name);
        writeFileSync(path, lineEnding(readFileSync(path, "utf-8").replaceAll("\r\n", "\n")));
      }
      const saved = promote(proj, practicesInProgress(proj, "default"));
      expect(saved.status, saved.out).toBe(0);
      return files(proj, "default");
    };
    const unix = saveOn((text) => text);
    const windows = saveOn(crlf);
    expect(windows.team).toBe(crlf(unix.team));
    expect(windows.project).toBe(crlf(unix.project));
    expect(unix.team).toContain("## Way of Working\n\nTrunk-based, branches live a day.\n");
  });
});

describe("Practices Discovery's save in a team.md trimmed by hand", () => {
  test("the file keeps its own text and order and gains only the missing section, at its end", () => {
    const proj = createTestProject();
    created.push(proj);
    seedAidlcMemory(proj);
    const teamPath = join(memoryOf(proj, "default"), "team.md");
    const seed = readFileSync(teamPath, "utf-8");
    const start = seed.indexOf("## Deployment\n");
    const end = seed.indexOf("## Code Style\n");
    expect(start).toBeGreaterThan(-1);
    const trimmed = seed.slice(0, start) + seed.slice(end);
    writeFileSync(teamPath, trimmed);
    const draftDir = practicesInProgress(proj, "default");

    const saved = promote(proj, draftDir);
    expect(saved.status, saved.out).toBe(0);
    const after = readFileSync(teamPath, "utf-8");
    // Everything but the four replaced sections is where it was.
    const headings = (text: string) => text.split("\n").filter((line) => line.startsWith("## "));
    expect(headings(after)).toEqual([...headings(trimmed), "## Deployment"]);
    expect(after.endsWith("## Deployment\n\nWeekly, through the GitHub Actions pipeline.\n")).toBe(true);
    // The file's own last section, Corrections, is left as it was, one blank line above the added heading.
    const tail = trimmed.slice(trimmed.indexOf("## Corrections"));
    expect(after.slice(after.indexOf("## Corrections"), after.indexOf("## Deployment"))).toBe(`${tail}\n`);

    const again = promote(proj, draftDir);
    expect(again.status, again.out).toBe(0);
    expect(readFileSync(teamPath, "utf-8")).toBe(after);
  });
});

const DIR_LINK = process.platform === "win32" ? "junction" : "dir";
const REFUSED = "practices-promote failed: nothing was saved: ";
// The refusal is printed as JSON, so a Windows path shows its separators escaped.
const shown = (path: string): string => JSON.stringify(path).slice(1, -1);
const MEMORY_REL = join("aidlc", "spaces", "default", "memory");

describe("Practices Discovery's save through a link (#4379)", () => {
  // A default-space project at the gate, with a folder beside aidlc/ that a
  // link can point at.
  function linkedProject(): { proj: string; draftDir: string; memory: string; outside: string } {
    const proj = createTestProject();
    created.push(proj);
    seedAidlcMemory(proj);
    const draftDir = practicesInProgress(proj, "default");
    const outside = join(proj, "elsewhere");
    mkdirSync(outside, { recursive: true });
    return { proj, draftDir, memory: memoryOf(proj, "default"), outside };
  }

  function audit(proj: string): string {
    return readFileSync(seededAuditShard(proj, "default"), "utf-8");
  }

  // The line names the link, leaves replacing it to the person (a team may
  // share its memory through it on purpose), and gives one next step.
  function expectRefused(proj: string, saved: { status: number | null; out: string }): void {
    expect(saved.status, saved.out).not.toBe(0);
    expect(saved.out).toContain(REFUSED);
    expect(saved.out).toContain("is the person's choice; if they replace it, run practices-promote again.");
    expect(saved.out).not.toContain("no path component");
    expect(saved.out).not.toContain("Copy the file");
    expect(audit(proj)).not.toContain("PRACTICES_AFFIRMED");
    expect(readFileSync(seededStateFile(proj, "default"), "utf-8")).toContain("- **Practices Affirmed Timestamp**:\n");
  }

  test("a linked memory folder is refused and the folder it points at is left as it was", () => {
    const { proj, draftDir, memory, outside } = linkedProject();
    cpSync(memory, outside, { recursive: true });
    rmSync(memory, { recursive: true });
    symlinkSync(outside, memory, DIR_LINK);
    const before = { team: readFileSync(join(outside, "team.md"), "utf-8"), project: readFileSync(join(outside, "project.md"), "utf-8") };

    const saved = promote(proj, draftDir);
    expectRefused(proj, saved);
    expect(saved.out).toContain(`${shown(MEMORY_REL)} is a link.`);
    expect(readFileSync(join(outside, "team.md"), "utf-8")).toBe(before.team);
    expect(readFileSync(join(outside, "project.md"), "utf-8")).toBe(before.project);
  });

  test("a linked aidlc/spaces folder is refused before either file is written", () => {
    const { proj, draftDir, outside } = linkedProject();
    const spaces = join(proj, "aidlc", "spaces");
    cpSync(spaces, outside, { recursive: true });
    rmSync(spaces, { recursive: true });
    symlinkSync(outside, spaces, DIR_LINK);
    const outsideMemory = join(outside, "default", "memory");
    const before = { team: readFileSync(join(outsideMemory, "team.md"), "utf-8"), project: readFileSync(join(outsideMemory, "project.md"), "utf-8") };

    const saved = promote(proj, draftDir);
    expectRefused(proj, saved);
    expect(saved.out).toContain(`${shown(join("aidlc", "spaces"))} is a link.`);
    expect(readFileSync(join(outsideMemory, "team.md"), "utf-8")).toBe(before.team);
    expect(readFileSync(join(outsideMemory, "project.md"), "utf-8")).toBe(before.project);
  });

  for (const [linked, other] of [["team.md", "project.md"], ["project.md", "team.md"]] as const) {
    test(`a ${linked} that links to a file elsewhere is refused, and ${other} is not written either`, () => {
      const { proj, draftDir, memory, outside } = linkedProject();
      const target = join(outside, linked);
      writeFileSync(target, readFileSync(join(memory, linked), "utf-8"));
      rmSync(join(memory, linked));
      symlinkSync(target, join(memory, linked));
      const before = readFileSync(target, "utf-8");
      const otherBefore = readFileSync(join(memory, other), "utf-8");

      const saved = promote(proj, draftDir);
      expectRefused(proj, saved);
      expect(saved.out).toContain(`${shown(join(MEMORY_REL, linked))} is a link.`);
      expect(readFileSync(target, "utf-8")).toBe(before);
      expect(readFileSync(join(memory, other), "utf-8")).toBe(otherBefore);
    });

    test(`a ${linked} hardlinked to a file elsewhere is refused, and neither file changes`, () => {
      const { proj, draftDir, memory, outside } = linkedProject();
      const target = join(outside, linked);
      linkSync(join(memory, linked), target);
      const before = readFileSync(target, "utf-8");
      const otherBefore = readFileSync(join(memory, other), "utf-8");

      const saved = promote(proj, draftDir);
      expectRefused(proj, saved);
      expect(saved.out).toContain(`${shown(join(MEMORY_REL, linked))} is a hardlink`);
      expect(readFileSync(target, "utf-8")).toBe(before);
      expect(readFileSync(join(memory, linked), "utf-8")).toBe(before);
      expect(readFileSync(join(memory, other), "utf-8")).toBe(otherBefore);
    });

    test(`a dangling ${linked} link is refused and nothing is made where it points`, () => {
      const { proj, draftDir, memory, outside } = linkedProject();
      const target = join(outside, `missing-${linked}`);
      rmSync(join(memory, linked));
      symlinkSync(target, join(memory, linked));
      const otherBefore = readFileSync(join(memory, other), "utf-8");

      const saved = promote(proj, draftDir);
      expectRefused(proj, saved);
      expect(saved.out).toContain(`${shown(join(MEMORY_REL, linked))} is a link.`);
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(join(memory, other), "utf-8")).toBe(otherBefore);
    });
  }

  // The rules the save checks its evidence against are read from these files,
  // so the link stops it before that read too: a link to a pipe would hang it.
  test.skipIf(process.platform === "win32")("a team.md linked to a pipe elsewhere is refused before anything reads it", () => {
    const { proj, draftDir, memory, outside } = linkedProject();
    const pipe = join(outside, "team.md");
    const made = spawnSync("mkfifo", [pipe]);
    expect(made.status, String(made.stderr)).toBe(0);
    rmSync(join(memory, "team.md"));
    symlinkSync(pipe, join(memory, "team.md"));

    const saved = promote(proj, draftDir);
    expectRefused(proj, saved);
    expect(saved.out).toContain(`${shown(join(MEMORY_REL, "team.md"))} is a link.`);
  });

  test("a dangling memory folder link is refused and nothing is made where it points", () => {
    const { proj, draftDir, memory, outside } = linkedProject();
    const target = join(outside, "missing-memory");
    rmSync(memory, { recursive: true });
    symlinkSync(target, memory, DIR_LINK);

    const saved = promote(proj, draftDir);
    expectRefused(proj, saved);
    expect(saved.out).toContain(`${shown(MEMORY_REL)} is a link.`);
    expect(existsSync(target)).toBe(false);
  });

  test("--target-dir with plain files is saved, and a linked team.md in it is refused", () => {
    const { proj, draftDir, outside } = linkedProject();
    const target = join(proj, "fixture-memory");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "team.md"), "# Team practices\n");
    writeFileSync(join(target, "project.md"), "# Project overrides\n");
    const args = (): string[] => [
      STATE, "practices-promote",
      "--team-practices", join(draftDir, "team-practices.md"),
      "--discovered-rules", join(draftDir, "discovered-rules.md"),
      "--target-dir", target, "--project-dir", proj,
    ];
    const saved = run(proj, args());
    expect(saved.status, saved.out).toBe(0);
    expect(readFileSync(join(target, "team.md"), "utf-8")).toBe(`# Team practices\n\n${SAVED_SECTIONS}`);

    writeFileSync(join(outside, "team.md"), "# Elsewhere\n");
    rmSync(join(target, "team.md"));
    symlinkSync(join(outside, "team.md"), join(target, "team.md"));
    const refused = run(proj, args());
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toContain(`${REFUSED}team.md is a link.`);
    expect(readFileSync(join(outside, "team.md"), "utf-8")).toBe("# Elsewhere\n");
  });
});

// Approve puts a new file in the place of team.md and of project.md, and the
// new file takes the permission bits of the one it replaces: a file kept at
// 600 stays 600, and a read-only one is saved and is read-only again.
describe("Practices Discovery's save keeps the mode of team.md and project.md", () => {
  const modeOf = (path: string): number => statSync(path).mode & 0o777;

  // A default-space project at the gate, with its two files.
  function atGate(): { proj: string; draftDir: string; team: string; project: string } {
    const proj = createTestProject();
    created.push(proj);
    seedAidlcMemory(proj);
    const draftDir = practicesInProgress(proj, "default");
    openGate(proj);
    const memory = memoryOf(proj, "default");
    return { proj, draftDir, team: join(memory, "team.md"), project: join(memory, "project.md") };
  }

  function expectSaved(saved: { status: number | null; out: string }, team: string, project: string): void {
    expect(saved.status, saved.out).toBe(0);
    expect(readFileSync(team, "utf-8")).toContain("Trunk-based, branches live a day.");
    expect(readFileSync(project, "utf-8")).toContain("ALWAYS validate request bodies with zod");
  }

  // Windows keeps one part of a mode, a file's read-only mark: 600 and 640
  // cannot be set or told apart there.
  test.skipIf(process.platform === "win32")("a team.md set to 600 and a project.md set to 640 are 600 and 640 after Approve", () => {
    const { proj, draftDir, team, project } = atGate();
    chmodSync(team, 0o600);
    chmodSync(project, 0o640);

    expectSaved(promote(proj, draftDir), team, project);
    expect({ team: modeOf(team), project: modeOf(project) }).toEqual({ team: 0o600, project: 0o640 });
  });

  // Windows will not replace a file that carries the read-only mark: the save
  // stops at such a file there, as it did before, so it has no mode to keep.
  test.skipIf(process.platform === "win32")("a read-only team.md and project.md are saved at Approve and are read-only again", () => {
    const { proj, draftDir, team, project } = atGate();
    chmodSync(team, 0o444);
    chmodSync(project, 0o440);
    try {
      // Neither file can be written before the save.
      expect({ team: modeOf(team) & 0o222, project: modeOf(project) & 0o222 }).toEqual({ team: 0, project: 0 });

      expectSaved(promote(proj, draftDir), team, project);
      expect({ team: modeOf(team), project: modeOf(project) }).toEqual({ team: 0o444, project: 0o440 });
    } finally {
      chmodSync(team, 0o644);
      chmodSync(project, 0o644);
    }
  });

  test("files with the mode a new file gets keep it at Approve", () => {
    const { proj, draftDir, team, project } = atGate();
    const beside = join(proj, "a-new-file");
    writeFileSync(beside, "");
    const plain = modeOf(beside);
    chmodSync(team, plain);
    chmodSync(project, plain);

    expectSaved(promote(proj, draftDir), team, project);
    expect({ team: modeOf(team), project: modeOf(project) }).toEqual({ team: plain, project: plain });
  });
});
