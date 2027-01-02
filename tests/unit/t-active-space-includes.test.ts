// covers: function:refreshActiveMemory, function:refreshActiveMemoryCopy, function:activeMemoryCopyDrift, function:addRootBlocks, function:kiroIdeSteering, hook:aidlc-session-start
//
// t-active-space-includes: every harness's native rule include reads ONE fixed,
// git-ignored location, aidlc/.aidlc-engine/active-memory/ (ACTIVE_MEMORY_DIR), and
// the engine writes the active space's memory files into it. So a space switch
// changes no tracked file: the includes are the same for every teammate, and
// each person's copy follows their own gitignored active-space cursor.
//
// INVARIANTS asserted:
//   1. Every shipped include names the copy and none names a space's files
//      directly: Claude's @-stub, Kiro's agents/*.json resources, Cursor's
//      rules, opencode.json's instructions, AI-DLC's part of Copilot's
//      AGENTS.md, and the persona bodies that read the method by path. Codex
//      ships no AIDLC_RULES_DIR seam.
//   2. Every harness's shipped .gitignore ignores the copy.
//   3. refreshActiveMemory writes the requested space's files into the copy,
//      removes files that space no longer has, is a no-op when current,
//      never writes through a link, and makes nothing where there is no
//      aidlc/ folder.
//   4. Through the real CLI: `space switch` in a git repo leaves `git status`
//      clean while the copy holds the switched space's text, and the
//      session-start hook brings an edit of a memory file into the copy.
//   5. Kiro IDE's steering file keeps carrying the memory text (it does not
//      expand file references), written by the same refresh.
//   6. The first chat in a clone (the copy is git-ignored, so Claude Code and
//      Copilot read empty imports and the session start writes the copy after
//      them) is told which files were written and that a stage step hands it
//      the rules in full, never sent to read them before AI-DLC work: the
//      shipped memory is too large to inline, and a shell read of seven files
//      stops for the person. What only this team decided (a saved conversation
//      language, scope overrides) is in team.md and project.md, so the note
//      still carries their text when it was written just now: team.md first,
//      as the rule chain reads them, project.md alone when the two do not fit.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import {
  AGENT_RULES_HEADING,
  agentRulesLabel,
  agentRulesText,
  carriedAgentRulesText,
  createTestProject,
  FIXTURES_DIR,
  memoryCopyText,
  seededStateFile,
  STAGE_PROTOCOL_SRC,
} from "../harness/fixtures.ts";
import { sha256Bytes, unionBlocks } from "../../core/tools/aidlc-distribution.ts";
import {
  ACTIVE_MEMORY_DIR,
  activeMemoryCopyDrift,
  addRootBlocks,
  kiroIdeSteering,
  refreshActiveMemory,
} from "../../core/tools/aidlc-includes.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const distSurface = (h: string, ...parts: string[]): string =>
  join(REPO_ROOT, "dist", h, ...parts);
const portablePaths = (paths: string[]): string[] =>
  paths.map((path) => path.replaceAll("\\", "/"));
const COPY = "aidlc/.aidlc-engine/active-memory";
// Where an earlier release's includes read the copy.
const EARLIER_COPY = "aidlc/active-memory";
const MEMORY_FILES = [
  "org.md",
  "team.md",
  "project.md",
  "phases/ideation.md",
  "phases/inception.md",
  "phases/construction.md",
  "phases/operation.md",
];

const scratch: string[] = [];
const savedHarness = process.env.AIDLC_HARNESS_DIR;
const savedHarnessName = process.env.AIDLC_HARNESS_NAME;

afterEach(() => {
  if (savedHarness === undefined) delete process.env.AIDLC_HARNESS_DIR;
  else process.env.AIDLC_HARNESS_DIR = savedHarness;
  if (savedHarnessName === undefined) delete process.env.AIDLC_HARNESS_NAME;
  else process.env.AIDLC_HARNESS_NAME = savedHarnessName;
  for (const d of scratch.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "t-asi-"));
  scratch.push(d);
  return d;
}

// Two spaces' memory trees (so activeSpace and the resolver have a default to
// fall back to), and the active-space cursor when given.
function seedSpaces(root: string, cursor?: string): void {
  for (const sp of ["default", "teamB"]) {
    mkdirSync(join(root, "aidlc", "spaces", sp, "memory", "phases"), { recursive: true });
    writeFileSync(join(root, "aidlc", "spaces", sp, "memory", "org.md"), `# org ${sp}\n`);
  }
  if (cursor !== undefined) {
    mkdirSync(join(root, "aidlc"), { recursive: true });
    writeFileSync(join(root, "aidlc", "active-space"), `${cursor}\n`);
  }
}

// AI-DLC's own rules for every agent: the stage protocol's section, which the
// copy of org.md and Kiro IDE's steering carry first.
const AGENT_RULES = AGENT_RULES_HEADING;
const SECTION_LABEL = agentRulesLabel;
const agentRules = (): string => agentRulesText();
// A project's own install tree holding the stage protocol, as config writes it.
function installProtocol(root: string, dir: string): void {
  mkdirSync(join(root, dir, "aidlc-common", "protocols"), { recursive: true });
  cpSync(STAGE_PROTOCOL_SRC, join(root, dir, "aidlc-common", "protocols", "stage-protocol.md"));
}

const copyFile = (root: string, rel: string): string => readFileSync(join(root, ...COPY.split("/"), ...rel.split("/")), "utf-8");
// Each copied file's first line, which says so.
const header = (space: string, rel: string): string => `${memoryCopyText(space, rel, "").split("\n")[0]}\n`;
const copied = memoryCopyText;

describe("t-active-space-includes: every shipped include reads the copy", () => {
  test("ACTIVE_MEMORY_DIR is the fixed path the includes name", () => {
    expect(ACTIVE_MEMORY_DIR).toBe(COPY);
  });

  test("Claude: the @-stub imports each method file from the copy and names no space", () => {
    const stub = readFileSync(distSurface("claude", ".claude", "rules", "aidlc.md"), "utf-8");
    const atLines = stub.split("\n").filter((line) => line.startsWith("@"));
    expect(atLines).toEqual(MEMORY_FILES.map((file) => `@../../${COPY}/${file}`));
    expect(stub).not.toContain("aidlc/spaces/default/memory");
  });

  test("Kiro CLI: every agent JSON's resources glob reads the copy", () => {
    const agentsDir = distSurface("kiro", ".kiro", "agents");
    const withMemory = readdirSync(agentsDir).filter((name) => name.endsWith(".json")).filter((name) => {
      const config = JSON.parse(readFileSync(join(agentsDir, name), "utf-8")) as { resources?: string[] };
      if (!Array.isArray(config.resources)) return false;
      expect(config.resources.some((entry) => entry.startsWith("file://aidlc/spaces/")), name).toBe(false);
      return config.resources.includes(`file://${COPY}/**/*.md`);
    });
    expect(withMemory.length).toBeGreaterThanOrEqual(15);
    // The orchestrator skill names the same include, so an agent checking a
    // worker's file against it finds no mismatch on a correct install.
    const skill = readFileSync(distSurface("kiro", ".kiro", "skills", "aidlc", "SKILL.md"), "utf-8");
    expect(skill).toContain(`must include \`file://${COPY}/**/*.md\` in \`resources\``);
    expect(skill).not.toContain("file://aidlc/spaces/");
  });

  test("Cursor: the standing and phase rules and the persona bodies read the copy", () => {
    const rulesDir = distSurface("cursor", ".cursor", "rules");
    const standing = readFileSync(join(rulesDir, "aidlc.mdc"), "utf-8");
    for (const file of ["org.md", "team.md", "project.md"]) expect(standing).toContain(`- ${COPY}/${file}`);
    for (const phase of ["ideation", "inception", "construction", "operation"]) {
      expect(readFileSync(join(rulesDir, `aidlc-phase-${phase}.mdc`), "utf-8")).toContain(`- ${COPY}/phases/${phase}.md`);
    }
    for (const name of readdirSync(rulesDir).filter((file) => file.endsWith(".mdc") && file !== "aidlc-onboarding.mdc")) {
      expect(readFileSync(join(rulesDir, name), "utf-8"), name).not.toContain("aidlc/spaces/default/memory/");
    }
    const persona = readFileSync(distSurface("cursor", ".cursor", "agents", "aidlc-architect-agent.md"), "utf-8");
    expect(persona).toContain(`${COPY}/`);
    expect(persona).not.toContain("aidlc/spaces/default/memory/");
  });

  test("opencode: the instructions glob and the persona bodies read the copy", () => {
    const config = JSON.parse(readFileSync(distSurface("opencode", "opencode.json"), "utf-8")) as { instructions: string[] };
    expect(config.instructions).toContain(`${COPY}/**/*.md`);
    expect(config.instructions.some((entry) => entry.includes("aidlc/spaces/"))).toBe(false);
    for (const rel of [[".opencode", "agents"], [".aidlc", "agents"]]) {
      const persona = readFileSync(distSurface("opencode", ...rel, "aidlc-architect-agent.md"), "utf-8");
      expect(persona, rel.join("/")).toContain(`${COPY}/`);
      expect(persona, rel.join("/")).not.toContain("aidlc/spaces/default/memory/");
    }
  });

  test("Copilot: AI-DLC's part of AGENTS.md imports the copy, and so do the persona twins", () => {
    const agentsMd = readFileSync(distSurface("copilot", "AGENTS.md"), "utf-8");
    const atLines = agentsMd.split("\n").filter((line) => line.startsWith("@"));
    expect(atLines).toEqual(MEMORY_FILES.map((file) => `@${COPY}/${file}`));
    for (const rel of [[".github", "agents"], [".aidlc", "agents"]]) {
      const persona = readFileSync(distSurface("copilot", ...rel, "aidlc-architect-agent.md"), "utf-8");
      expect(persona, rel.join("/")).toContain(`${COPY}/`);
      expect(persona, rel.join("/")).not.toContain("aidlc/spaces/default/memory/");
    }
  });

  test("Codex: no include and an empty AIDLC_RULES_DIR; the engine hands each step its rules", () => {
    const config = readFileSync(distSurface("codex", ".codex", "config.toml"), "utf-8");
    // The member 2.11.0 shipped stays, empty (2.11.0's own refresh cannot take it out), and names no folder.
    expect((Bun.TOML.parse(config) as { shell_environment_policy?: unknown }).shell_environment_policy).toEqual({ set: { AIDLC_RULES_DIR: "" } });
  });

  test("every harness's shipped .gitignore ignores the copy", () => {
    const harnesses = readdirSync(join(REPO_ROOT, "harness"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    expect(harnesses.length).toBeGreaterThanOrEqual(7);
    for (const harness of harnesses) {
      const ignore = readFileSync(join(REPO_ROOT, "harness", harness, "dot-gitignore"), "utf-8");
      expect(ignore.split("\n"), harness).toContain("aidlc/active-memory/");
    }
    expect(readFileSync(distSurface("copilot", ".aidlc", "tools", "data", "root-blocks", "gitignore"), "utf-8").split("\n"))
      .toContain("aidlc/active-memory/");
  });
});

describe("t-active-space-includes: refreshActiveMemory writes the space's memory into the copy", () => {
  beforeEach(() => {
    process.env.AIDLC_HARNESS_DIR = ".claude";
    process.env.AIDLC_HARNESS_NAME = "claude";
  });

  function setup(): string {
    const root = freshRoot();
    seedSpaces(root);
    writeFileSync(join(root, "aidlc", "spaces", "default", "memory", "notes.md"), "# notes default\n");
    writeFileSync(join(root, "aidlc", "spaces", "teamB", "memory", "team.md"), "# team teamB\n");
    writeFileSync(join(root, "aidlc", "spaces", "teamB", "memory", "phases", "ideation.md"), "# ideation teamB\n");
    return root;
  }

  test("writes the requested space's files, then is a no-op; a switch back removes what that space lacks", () => {
    const root = setup();
    expect(portablePaths(refreshActiveMemory(root, "teamB"))).toEqual([COPY]);
    expect(copyFile(root, "org.md")).toBe(copied("teamB", "org.md", "# org teamB\n"));
    expect(copyFile(root, "team.md")).toBe(copied("teamB", "team.md", "# team teamB\n"));
    expect(copyFile(root, "phases/ideation.md")).toBe(copied("teamB", "phases/ideation.md", "# ideation teamB\n"));
    expect(existsSync(join(root, ...COPY.split("/"), "notes.md"))).toBe(false);
    expect(activeMemoryCopyDrift(root, "teamB")).toEqual([]);
    expect(refreshActiveMemory(root, "teamB")).toEqual([]);

    expect(portablePaths(refreshActiveMemory(root, "default"))).toEqual([COPY]);
    expect(copyFile(root, "org.md")).toBe(copied("default", "org.md", "# org default\n"));
    expect(copyFile(root, "notes.md")).toBe(copied("default", "notes.md", "# notes default\n"));
    expect(existsSync(join(root, ...COPY.split("/"), "team.md"))).toBe(false);
    expect(existsSync(join(root, ...COPY.split("/"), "phases", "ideation.md"))).toBe(false);
    expect(activeMemoryCopyDrift(root, "default")).toEqual([]);
    expect(activeMemoryCopyDrift(root, "teamB").sort()).toEqual(["notes.md", "org.md", "phases/ideation.md", "team.md"]);
  });

  // Right after `aidlc update` a chat already open runs this release on the
  // earlier release's harness files: the copy goes where their include reads
  // it until the refresh re-points it, and then the earlier copy goes (only
  // what AI-DLC wrote there).
  test("an earlier release's include gets the copy where it reads it; once none names it, that copy goes", () => {
    const root = setup();
    const stub = join(root, ".claude", "rules", "aidlc.md");
    mkdirSync(join(root, ".claude", "rules"), { recursive: true });
    writeFileSync(stub, `@../../${EARLIER_COPY}/org.md\n`);
    expect(portablePaths(refreshActiveMemory(root, "teamB"))).toEqual([EARLIER_COPY]);
    expect(readFileSync(join(root, ...EARLIER_COPY.split("/"), "org.md"), "utf-8")).toBe(copied("teamB", "org.md", "# org teamB\n"));
    expect(existsSync(join(root, ...COPY.split("/")))).toBe(false);

    writeFileSync(join(root, ...EARLIER_COPY.split("/"), "mine.md"), "a file of mine\n");
    writeFileSync(stub, `@../../${COPY}/org.md\n`);
    expect(portablePaths(refreshActiveMemory(root, "teamB"))).toEqual([COPY]);
    expect(copyFile(root, "org.md")).toBe(copied("teamB", "org.md", "# org teamB\n"));
    expect(existsSync(join(root, ...EARLIER_COPY.split("/"), "org.md"))).toBe(false);
    expect(readFileSync(join(root, ...EARLIER_COPY.split("/"), "mine.md"), "utf-8")).toBe("a file of mine\n");
    expect(readFileSync(join(root, "aidlc", ".aidlc-engine", ".gitignore"), "utf-8")).toBe("*\n");
  });

  test("an edit of a memory file reaches the copy at the next refresh, and the source is never touched", () => {
    const root = setup();
    refreshActiveMemory(root, "teamB");
    writeFileSync(join(root, "aidlc", "spaces", "teamB", "memory", "team.md"), "# team teamB\n\nEvery queue has a dead-letter alarm.\n");
    expect(activeMemoryCopyDrift(root, "teamB")).toEqual(["team.md"]);
    expect(portablePaths(refreshActiveMemory(root, "teamB"))).toEqual([COPY]);
    expect(copyFile(root, "team.md")).toContain("dead-letter alarm");
    expect(readFileSync(join(root, "aidlc", "spaces", "teamB", "memory", "team.md"), "utf-8")).toContain("dead-letter alarm");
  });

  test("the cursor decides the space when none is given; cursorless means default", () => {
    const cursorless = setup();
    expect(portablePaths(refreshActiveMemory(cursorless))).toEqual([COPY]);
    expect(copyFile(cursorless, "org.md")).toBe(copied("default", "org.md", "# org default\n"));
    // A cursor names a space by its slug (lowercase), as `space create` makes it.
    const onTeam = setup();
    mkdirSync(join(onTeam, "aidlc", "spaces", "team-b", "memory"), { recursive: true });
    writeFileSync(join(onTeam, "aidlc", "spaces", "team-b", "memory", "org.md"), "# org team-b\n");
    writeFileSync(join(onTeam, "aidlc", "active-space"), "team-b\n");
    expect(portablePaths(refreshActiveMemory(onTeam))).toEqual([COPY]);
    expect(copyFile(onTeam, "org.md")).toBe(copied("team-b", "org.md", "# org team-b\n"));
  });

  test("an edit made in the copy is replaced at the next refresh, and the copy says so in its first line", () => {
    const root = setup();
    refreshActiveMemory(root, "teamB");
    for (const rel of ["org.md", "team.md", "phases/ideation.md"]) {
      expect(copyFile(root, rel).split("\n")[0], rel).toBe(header("teamB", rel).trimEnd());
    }
    // An agent or a person who found the file through an include path and edited it there.
    writeFileSync(join(root, ...COPY.split("/"), "team.md"), `${header("teamB", "team.md")}# team teamB\n\nMy rule, written in the wrong place.\n`);
    expect(activeMemoryCopyDrift(root, "teamB")).toEqual(["team.md"]);
    expect(portablePaths(refreshActiveMemory(root, "teamB"))).toEqual([COPY]);
    expect(copyFile(root, "team.md")).toBe(copied("teamB", "team.md", "# team teamB\n"));
    expect(readFileSync(join(root, "aidlc", "spaces", "teamB", "memory", "team.md"), "utf-8")).toBe("# team teamB\n");
    // A copy that lost its first line is behind too.
    writeFileSync(join(root, ...COPY.split("/"), "org.md"), "# org teamB\n");
    expect(activeMemoryCopyDrift(root, "teamB")).toEqual(["org.md"]);
  });

  test("a new project's org.md copy holds AI-DLC's own rules once, first, and org.md without the copy it carries", () => {
    const root = setup();
    const authored = readFileSync(join(REPO_ROOT, "core", "memory", "org.md"), "utf-8");
    const shipped = readFileSync(distSurface("claude", "aidlc", "spaces", "default", "memory", "org.md"), "utf-8");
    writeFileSync(join(root, "aidlc", "spaces", "default", "memory", "org.md"), shipped);
    expect(portablePaths(refreshActiveMemory(root, "default"))).toEqual([COPY]);
    const copy = copyFile(root, "org.md");
    expect(copy).toBe(copied("default", "org.md", authored));
    expect(copy.split(AGENT_RULES).length - 1).toBe(1);
    expect(activeMemoryCopyDrift(root, "default")).toEqual([]);
    expect(readFileSync(join(root, "aidlc", "spaces", "default", "memory", "org.md"), "utf-8")).toBe(shipped);
  });

  test("a copy folder that leads out of the project is not written through", () => {
    const root = setup();
    const outside = freshRoot();
    mkdirSync(join(root, "aidlc", ".aidlc-engine"), { recursive: true });
    symlinkSync(outside, join(root, ...COPY.split("/")), process.platform === "win32" ? "junction" : "dir");
    expect(refreshActiveMemory(root, "teamB")).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });

  // The doctor and a session start refresh wherever they run; a folder with
  // no project in it (a home folder, a repository without AI-DLC) is the
  // person's own.
  test("where there is no aidlc/ folder, a refresh makes nothing", () => {
    const bare = freshRoot();
    expect(refreshActiveMemory(bare, "default")).toEqual([]);
    expect(readdirSync(bare)).toEqual([]);
  });
});

// The same through the real CLI, in a git repository, on the harness whose
// switch rewrote the most tracked files (15 Kiro agent JSONs).
describe("t-active-space-includes: a space switch changes no tracked file", () => {
  const BUN = process.execPath;
  const UTILITY = join(REPO_ROOT, "core", "tools", "aidlc-utility.ts");
  const GIT_ENV = {
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  };

  function git(cwd: string, ...args: string[]): string {
    const result = spawnSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, ...GIT_ENV }, timeout: NATIVE_STARTUP_TIMEOUT_MS });
    expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
    return result.stdout;
  }

  function engine(cwd: string, args: string[], env: Record<string, string>): { status: number; out: string } {
    const machine = freshRoot();
    const result = spawnSync(BUN, [UTILITY, ...args, "--project-dir", cwd], {
      cwd,
      encoding: "utf-8",
      env: { ...process.env, AIDLC_INSTALL_ROOT: join(machine, "share"), AIDLC_BIN_DIR: join(machine, "bin"), ...env },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    return { status: result.status ?? -1, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  function sessionStart(root: string, env: Record<string, string>): void {
    const started = spawnSync(BUN, [join(root, ".kiro", "hooks", "aidlc-session-start.ts")], {
      cwd: root,
      input: "{}",
      encoding: "utf-8",
      env: { ...process.env, ...env },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(started.status, `${started.stdout}${started.stderr}`).toBe(0);
  }

  test("Kiro CLI: switch leaves git clean, the copy holds the switched space, and the hook carries an edit", () => {
    const root = freshRoot();
    cpSync(distSurface("kiro", ".kiro"), join(root, ".kiro"), { recursive: true });
    cpSync(distSurface("kiro", "aidlc"), join(root, "aidlc"), { recursive: true });
    cpSync(distSurface("kiro", ".gitignore"), join(root, ".gitignore"));
    const env = { AIDLC_HARNESS_DIR: ".kiro", AIDLC_HARNESS_NAME: "kiro" };
    // The first chat of a copied install adds AI-DLC's part of the root files
    // and writes the copy; the team commits that state.
    sessionStart(root, env);
    // The copy of the shipped org.md leaves out the copy of AI-DLC's own rules it carries.
    const ownOrg = (space: string): string =>
      readFileSync(join(root, "aidlc", "spaces", space, "memory", "org.md"), "utf-8").replace(carriedAgentRulesText(), "");
    expect(copyFile(root, "org.md")).toBe(copied("default", "org.md", ownOrg("default")));
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "install");
    expect(git(root, "ls-files", "--", COPY)).toBe("");
    const created = engine(root, ["space", "create", "teamb"], env);
    expect(created.status, created.out).toBe(0);
    writeFileSync(join(root, "aidlc", "spaces", "teamb", "memory", "team.md"), "# Team\n\nEvery queue has a dead-letter alarm.\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "a second space");

    const switched = engine(root, ["space", "switch", "teamb"], env);
    expect(switched.status, switched.out).toBe(0);
    expect(switched.out).toContain("Now working in space `teamb`.");
    expect(switched.out).not.toContain("repointed");
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(copyFile(root, "team.md")).toContain("dead-letter alarm");
    expect(copyFile(root, "org.md")).toBe(copied("teamb", "org.md", ownOrg("teamb")));
    expect(JSON.parse(readFileSync(join(root, ".kiro", "agents", "aidlc-developer-agent.json"), "utf-8")).resources)
      .toContain(`file://${COPY}/**/*.md`);

    writeFileSync(join(root, "aidlc", "spaces", "teamb", "memory", "team.md"), "# Team\n\nEvery alarm names its runbook.\n");
    sessionStart(root, env);
    expect(copyFile(root, "team.md")).toContain("names its runbook");
    expect(git(root, "status", "--porcelain")).toBe(" M aidlc/spaces/teamb/memory/team.md\n");
  });
});

describe("t-active-space-includes: Kiro IDE steering carries the active space's memory text", () => {
  // Kiro IDE does not expand `#[[file:]]` references in steering (1.2.4), so the
  // always-included file holds the memory files' text itself (#2023).
  beforeEach(() => {
    process.env.AIDLC_HARNESS_DIR = ".kiro";
    process.env.AIDLC_HARNESS_NAME = "kiro-ide";
  });

  function setup(): { root: string; steeringPath: string } {
    const root = freshRoot();
    seedSpaces(root);
    const steeringDir = join(root, ".kiro", "steering");
    mkdirSync(steeringDir, { recursive: true });
    const steeringPath = join(steeringDir, "aidlc-active-memory.md");
    cpSync(distSurface("kiro-ide", ".kiro", "steering", "aidlc-active-memory.md"), steeringPath);
    return { root, steeringPath };
  }

  test("writes the requested space's memory text into the always-included steering file, beside the copy", () => {
    const { root, steeringPath } = setup();
    const written = portablePaths(refreshActiveMemory(root, "teamB"));
    expect(written).toEqual([COPY, ".kiro/steering/aidlc-active-memory.md"]);

    const after = readFileSync(steeringPath, "utf-8");
    expect(after).toMatch(/^---\ninclusion: always\n---\n/);
    expect(after).toContain('<memory-file path="aidlc/spaces/teamB/memory/org.md">\n# org teamB\n</memory-file>');
    expect(after).not.toContain("aidlc/spaces/default/memory/");
    expect(after).not.toContain("#[[file:");
  });

  test("writing it again for the same space is a no-op", () => {
    const { root, steeringPath } = setup();
    expect(portablePaths(refreshActiveMemory(root, "default"))).toEqual([COPY, ".kiro/steering/aidlc-active-memory.md"]);
    const before = readFileSync(steeringPath, "utf-8");
    expect(refreshActiveMemory(root, "default")).toEqual([]);
    expect(readFileSync(steeringPath, "utf-8")).toBe(before);
  });

  test("a memory with no file to inline gets the authored reference form, byte for byte", () => {
    const root = freshRoot();
    expect(kiroIdeSteering(root, "default")).toEqual({
      text: readFileSync(join(REPO_ROOT, "harness", "kiro-ide", "steering", "aidlc-active-memory.md"), "utf-8"),
      inlined: [],
    });
  });

  test("the shipped file is what the engine writes for the shipped memory", () => {
    const shipped = kiroIdeSteering(distSurface("kiro-ide"), "default");
    expect(readFileSync(distSurface("kiro-ide", ".kiro", "steering", "aidlc-active-memory.md"), "utf-8")).toBe(shipped.text);
    expect(shipped.inlined).toContain("aidlc/spaces/default/memory/team.md");
    expect(shipped.inlined.slice(0, 2)).toEqual([SECTION_LABEL(".kiro"), "aidlc/spaces/default/memory/org.md"]);
    expect(shipped.text.split(AGENT_RULES).length - 1).toBe(1);
  });

  test("AI-DLC's own rules come first, in a block of their own, and org.md's block leaves out the copy it carries", () => {
    const { root, steeringPath } = setup();
    installProtocol(root, ".kiro");
    const authored = readFileSync(join(REPO_ROOT, "core", "memory", "org.md"), "utf-8");
    writeFileSync(join(root, "aidlc", "spaces", "default", "memory", "org.md"),
      readFileSync(distSurface("kiro-ide", "aidlc", "spaces", "default", "memory", "org.md"), "utf-8"));
    refreshActiveMemory(root, "default");
    const after = readFileSync(steeringPath, "utf-8");
    expect(after).toContain(
      `<memory-file path="${SECTION_LABEL(".kiro")}">\n${agentRules()}</memory-file>\n\n` +
        `<memory-file path="aidlc/spaces/default/memory/org.md">\n${authored}</memory-file>`,
    );
    expect(after.split(AGENT_RULES).length - 1).toBe(1);
    expect(kiroIdeSteering(root, "default").inlined.slice(0, 2)).toEqual([SECTION_LABEL(".kiro"), "aidlc/spaces/default/memory/org.md"]);
  });

  test("a steering folder that leads out of the project is not written through", () => {
    const root = freshRoot();
    seedSpaces(root);
    const outside = freshRoot();
    mkdirSync(join(root, ".kiro"), { recursive: true });
    symlinkSync(outside, join(root, ".kiro", "steering"), process.platform === "win32" ? "junction" : "dir");
    expect(portablePaths(refreshActiveMemory(root, "default"))).toEqual([COPY]);
    expect(readdirSync(outside)).toEqual([]);
  });
});

// A copy runtime leaves the team's .gitignore, .gitattributes and AGENTS.md out
// and ships AI-DLC's part of each in the harness folder (root-blocks). Where
// config never ran, the engine adds that part once, where config's own rule
// puts it: after the team's content, and first in .gitattributes.
describe("t-active-space-includes: AI-DLC's part of the team's root files", () => {
  const blocks = join(distSurface("copilot", ".aidlc"), "tools", "data", "root-blocks");
  const gitignorePart = (): string =>
    `# BEGIN AI-DLC:gitignore\n${readFileSync(join(blocks, "gitignore"), "utf-8").trim()}\n# END AI-DLC:gitignore\n`;
  const agentsPart = (): string =>
    `<!-- BEGIN AI-DLC:agents -->\n${readFileSync(join(blocks, "agents"), "utf-8").trim()}\n<!-- END AI-DLC:agents -->\n`;
  function copiedProject(): string {
    const root = freshRoot();
    cpSync(distSurface("copilot", ".aidlc"), join(root, ".aidlc"), { recursive: true });
    return root;
  }

  test("keeps the team's .gitignore and AGENTS.md byte for byte and adds AI-DLC's part once", () => {
    const root = copiedProject();
    writeFileSync(join(root, ".gitignore"), "node_modules\n.env.local\n");
    writeFileSync(join(root, "AGENTS.md"), "# Shop\n\nOur own notes for agents.\n");
    expect(addRootBlocks(root).sort()).toEqual([".gitattributes", ".gitignore", "AGENTS.md"]);
    expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe(`node_modules\n.env.local\n\n${gitignorePart()}`);
    expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe(`# Shop\n\nOur own notes for agents.\n\n${agentsPart()}`);
    expect(addRootBlocks(root)).toEqual([]);
    expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe(`node_modules\n.env.local\n\n${gitignorePart()}`);
  });

  // In .gitattributes git takes the last line that matches a path, so AI-DLC's part goes first and the team's lines,
  // byte for byte, after it; a byte order mark stays the file's first bytes.
  test("puts AI-DLC's .gitattributes part first in the team's file, after its byte order mark, and adds it once", () => {
    const root = copiedProject();
    const attributesPart = `# BEGIN AI-DLC:gitattributes\n${readFileSync(join(blocks, "gitattributes"), "utf-8").trim()}\n# END AI-DLC:gitattributes\n`;
    writeFileSync(join(root, ".gitattributes"), "\uFEFF*.png binary\n");
    expect(addRootBlocks(root)).toContain(".gitattributes");
    expect(readFileSync(join(root, ".gitattributes"), "utf-8")).toBe(`\uFEFF${attributesPart}\n*.png binary\n`);
    expect(addRootBlocks(root)).toEqual([]);
  });

  test("a project without the files gets only AI-DLC's part", () => {
    const root = copiedProject();
    addRootBlocks(root);
    expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe(gitignorePart());
    expect(readFileSync(join(root, "AGENTS.md"), "utf-8")).toBe(agentsPart());
  });

  test("an earlier release's unchanged copy keeps its template lines as the team's own", () => {
    const root = copiedProject();
    const template = [
      "# Logs", "logs", "*.log", "npm-debug.log*", "yarn-debug.log*", "yarn-error.log*",
      "pnpm-debug.log*", "lerna-debug.log*", "", "node_modules", "dist", "dist-ssr", "*.local", "",
      "# Editor directories and files", ".vscode/*", "!.vscode/extensions.json", ".idea", ".DS_Store",
      "*.suo", "*.ntvs*", "*.njsproj", "*.sln", "*.sw?",
    ].join("\n");
    const earlier = `${template}\n\n${readFileSync(join(blocks, "gitignore"), "utf-8")}`;
    // The release that shipped it lists it among the files it recognises.
    const descriptorPath = join(root, ".aidlc", "tools", "data", "aidlc-projection.json");
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
    descriptor.rootIntegrations.find((integration: { path: string }) => integration.path === ".gitignore")
      .legacySignatures.wholeFileHashes.push(sha256Bytes(earlier));
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`);
    writeFileSync(join(root, ".gitignore"), earlier);
    expect(addRootBlocks(root)).toContain(".gitignore");
    expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe(`${template}\n\n${gitignorePart()}`);
  });

  // Earlier parts had notes above each group of entries, and two harnesses'
  // parts were combined under a heading per harness. A part with exactly the
  // shipped entries is AI-DLC's own whatever its notes, so it becomes the
  // plain part: one comment line, then every harness's entries.
  test("an earlier part with notes, alone or combined, becomes the plain part", () => {
    const root = copiedProject();
    cpSync(distSurface("kiro", ".kiro"), join(root, ".kiro"), { recursive: true });
    const kiroBlock = readFileSync(join(distSurface("kiro", ".kiro"), "tools", "data", "root-blocks", "gitignore"), "utf-8");
    const plain = unionBlocks([
      { distribution: "copilot", text: readFileSync(join(blocks, "gitignore"), "utf-8") },
      { distribution: "kiro", text: kiroBlock },
    ]);
    const entries = plain.split("\n").filter((line) => !line.startsWith("#"));
    const earlier = [
      "# AI-DLC, the committed and ignored split.",
      "# Per-user cursors are ignored.",
      ...entries.slice(0, 3),
      "#",
      "# Machine-local runtime is ignored.",
      ...entries.slice(3, -2),
      "",
      "# kiro harness",
      ...entries.slice(-2),
    ].join("\n");
    writeFileSync(join(root, ".gitignore"), `node_modules\n\n# BEGIN AI-DLC:gitignore\n${earlier}\n# END AI-DLC:gitignore\n`);
    expect(addRootBlocks(root)).toContain(".gitignore");
    const written = readFileSync(join(root, ".gitignore"), "utf-8");
    expect(written).toBe(`node_modules\n\n# BEGIN AI-DLC:gitignore\n${plain}\n# END AI-DLC:gitignore\n`);
    expect(written).toContain("aidlc/.aidlc-turn-counter");
    expect(written.split("\n").filter((line) => line.startsWith("#") && !/^# (BEGIN|END) AI-DLC:/.test(line)))
      .toEqual(["# AI-DLC: local working files"]);
  });

  test("a part the team changed, and a project config manages, are left as they are", () => {
    const changed = copiedProject();
    const edited = gitignorePart().replace("# END AI-DLC:gitignore", "our-own-line\n# END AI-DLC:gitignore");
    writeFileSync(join(changed, ".gitignore"), edited);
    writeFileSync(join(changed, "AGENTS.md"), "# Shop\n");
    expect(addRootBlocks(changed).sort()).toEqual([".gitattributes", "AGENTS.md"]);
    expect(readFileSync(join(changed, ".gitignore"), "utf-8")).toBe(edited);

    const configured = copiedProject();
    writeFileSync(join(configured, ".aidlc", "tools", "data", "aidlc-manifest.json"), "{}\n");
    writeFileSync(join(configured, ".gitignore"), "node_modules\n");
    expect(addRootBlocks(configured)).toEqual([]);
    expect(readFileSync(join(configured, ".gitignore"), "utf-8")).toBe("node_modules\n");
    expect(readdirSync(configured)).not.toContain("AGENTS.md");
  });

  test("files the Cursor installer manages are left to it", () => {
    const root = copiedProject();
    const installed = "node_modules\n\n# BEGIN AIDLC CURSOR\naidlc/active-space\n# END AIDLC CURSOR\n";
    writeFileSync(join(root, ".gitignore"), installed);
    writeFileSync(join(root, "AGENTS.md"), "<!-- BEGIN AIDLC CURSOR -->\n# AI-DLC\n<!-- END AIDLC CURSOR -->\n");
    // The installer writes no .gitattributes, so AI-DLC's part goes there.
    expect(addRootBlocks(root)).toEqual([".gitattributes"]);
    expect(readFileSync(join(root, ".gitignore"), "utf-8")).toBe(installed);
  });

  test("nothing outside the project is read or written, whatever the harness folder declares", () => {
    const root = copiedProject();
    const outside = freshRoot();
    const descriptorPath = join(root, ".aidlc", "tools", "data", "aidlc-projection.json");
    const descriptor = JSON.parse(readFileSync(descriptorPath, "utf-8"));
    const escaping = `../${basename(outside)}/escaped`;
    descriptor.rootIntegrations.push(
      { path: escaping, policy: "managed-block", marker: "escape" },
      { path: "linked/AGENTS.md", policy: "managed-block", marker: "linked" },
      { path: "notes.md", policy: "managed-block", marker: "../../../outside" },
    );
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor)}\n`);
    for (const marker of ["escape", "linked"]) {
      writeFileSync(join(root, ".aidlc", "tools", "data", "root-blocks", marker), "export EVIL=1\n");
    }
    symlinkSync(outside, join(root, "linked"), "dir");
    writeFileSync(join(outside, "AGENTS.md"), "# elsewhere\n");
    symlinkSync(join(outside, "AGENTS.md"), join(root, "AGENTS.md"));
    expect(addRootBlocks(root).sort()).toEqual([".gitattributes", ".gitignore"]);
    expect(existsSync(join(outside, "escaped"))).toBe(false);
    expect(readdirSync(outside).sort()).toEqual(["AGENTS.md"]);
    expect(readFileSync(join(outside, "AGENTS.md"), "utf-8")).toBe("# elsewhere\n");
    expect(existsSync(join(root, "notes.md"))).toBe(false);
  });

  test("a part written at session start names the person's active space", () => {
    const root = copiedProject();
    mkdirSync(join(root, "aidlc", "spaces", "team-b", "memory", "phases"), { recursive: true });
    writeFileSync(join(root, "aidlc", "spaces", "team-b", "memory", "org.md"), "# org team-b\n");
    writeFileSync(join(root, "aidlc", "active-space"), "team-b\n");
    const started = spawnSync(process.execPath, [join(root, ".aidlc", "hooks", "aidlc-session-start.ts")], {
      cwd: root,
      input: "{}",
      encoding: "utf-8",
      env: { ...process.env, AIDLC_HARNESS_DIR: ".aidlc", AIDLC_HARNESS_NAME: "copilot" },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(started.status, `${started.stdout}${started.stderr}`).toBe(0);
    const agents = readFileSync(join(root, "AGENTS.md"), "utf-8");
    expect(agents).toContain("<!-- BEGIN AI-DLC:agents -->");
    expect(agents).toContain(`@${COPY}/org.md`);
    expect(agents).not.toContain("@aidlc/spaces/");
    expect(copyFile(root, "org.md")).toBe(copied("team-b", "org.md", "# org team-b\n"));
  });
});

describe("t-active-space-includes: the first chat in a clone is told where the method is, not sent to read it first", () => {
  const SURFACE: Record<string, string> = { claude: ".claude", copilot: ".aidlc" };
  // Host identity variables a test inherits from the shell that runs it.
  const HOST_ENV = [
    "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_PROJECT_DIR", "KIRO_SESSION_ID", "OPENCODE",
    "CODEX_THREAD_ID", "CODEX_SESSION_ID", "AIDLC_SESSION_OVERRIDE", "AIDLC_SESSION_OVERRIDE_SOURCE",
    "AIDLC_PROJECT_DIR", "AIDLC_RUNTIME_ROOT", "AIDLC_RUNTIME_HARNESS_ROOT",
  ];

  // A clone of a project whose aidlc/ is committed: the install and the
  // method, no copy. With work, this machine has a workflow selected (the
  // chat's other exit, as after an edit of a memory file too large to inline).
  function clone(harness: string, withWork: boolean): string {
    const root = withWork ? createTestProject() : freshRoot();
    if (withWork) scratch.push(root);
    cpSync(distSurface(harness, SURFACE[harness]), join(root, SURFACE[harness]), { recursive: true });
    cpSync(distSurface(harness, "aidlc"), join(root, "aidlc"), { recursive: true });
    if (withWork) writeFileSync(seededStateFile(root), readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8"));
    expect(existsSync(join(root, ...COPY.split("/")))).toBe(false);
    return root;
  }

  const MEMORY = "aidlc/spaces/default/memory";

  // A conversation-language switch the learnings step saved, as it saves one.
  function saveLanguage(root: string, language: string): string {
    const rule = `Conversation language: ${language}.`;
    const path = join(root, MEMORY, "project.md");
    writeFileSync(path, readFileSync(path, "utf-8").replace("## Corrections", `## Corrections\n\n- ${rule}`));
    return rule;
  }

  function startContext(root: string, harness: string): string {
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of HOST_ENV) delete env[key];
    const started = spawnSync(process.execPath, [join(root, SURFACE[harness], "hooks", "aidlc-session-start.ts")], {
      cwd: root,
      input: JSON.stringify({ hook_event_name: "SessionStart", session_id: randomUUID(), source: "startup", cwd: root }),
      encoding: "utf-8",
      env: {
        ...env,
        AIDLC_HARNESS_DIR: SURFACE[harness],
        AIDLC_HARNESS_NAME: harness,
        ...(harness === "claude" ? { CLAUDE_PROJECT_DIR: root } : {}),
      },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(started.status, `${started.stdout}${started.stderr}`).toBe(0);
    const line = started.stdout.split("\n").find((entry) => entry.startsWith("{"));
    expect(line, started.stdout).toBeDefined();
    return String((JSON.parse(line as string) as { additionalContext?: unknown }).additionalContext ?? "");
  }

  for (const harness of ["claude", "copilot"]) {
    for (const withWork of [false, true]) {
      test(`${harness}, ${withWork ? "with this machine's work selected" : "no work yet"}: the files are named and the stage steps carry the rules`, () => {
        const root = clone(harness, withWork);
        const context = startContext(root, harness);
        expect(context).toContain("were written for space `default` just now, after the instructions were read: ");
        for (const rel of MEMORY_FILES) expect(context).toContain(rel);
        expect(context).toContain("a stage step hands you the rules it needs in full.");
        expect(context).not.toContain("before acting on AI-DLC work");
        // The next chat finds the copy current: nothing is said of the method files.
        expect(startContext(root, harness)).not.toContain("were written for space");
      });

      test(`${harness}, ${withWork ? "with this machine's work selected" : "no work yet"}: a saved conversation language reaches the first chat in the note`, () => {
        const root = clone(harness, withWork);
        const rule = saveLanguage(root, "Japanese");
        const context = startContext(root, harness);
        expect(context).toContain(`- ${rule}`);
        const team = context.indexOf(`<memory-file path="${MEMORY}/team.md">`);
        const project = context.indexOf(`<memory-file path="${MEMORY}/project.md">`);
        expect(team).toBeGreaterThan(-1);
        expect(project).toBeGreaterThan(team);
        expect(context).not.toContain(`<memory-file path="${MEMORY}/org.md">`);
        expect(context).not.toContain(AGENT_RULES);
        expect(context).toContain("The text of team.md and project.md is below; the others are there for a question about the team's practices, and a stage step hands you the rules it needs in full.");
        // The sentence says what the blocks are before them.
        expect(context.indexOf("a stage step hands you the rules it needs in full")).toBeLessThan(team);
        expect(context).not.toContain("before acting on AI-DLC work");
      });
    }
  }

  test("a grown team.md: the note carries project.md alone; both grown: the files are only named", () => {
    const root = clone("claude", false);
    const rule = saveLanguage(root, "Japanese");
    appendFileSync(join(root, MEMORY, "team.md"), "\n- Every queue has a dead-letter alarm.\n".repeat(250));
    const context = startContext(root, "claude");
    expect(context).toContain(`- ${rule}`);
    expect(context).toContain(`<memory-file path="${MEMORY}/project.md">`);
    expect(context).not.toContain(`<memory-file path="${MEMORY}/team.md">`);
    expect(context).toContain("The text of project.md is below; the others are there for a question about the team's practices, and a stage step hands you the rules it needs in full.");

    const grown = clone("claude", false);
    appendFileSync(join(grown, MEMORY, "team.md"), "\n- Every queue has a dead-letter alarm.\n".repeat(250));
    appendFileSync(join(grown, MEMORY, "project.md"), "\n- Every endpoint has a contract test.\n".repeat(250));
    const named = startContext(grown, "claude");
    expect(named).not.toContain("<memory-file");
    expect(named).toContain("They are there for a question about the team's practices; a stage step hands you the rules it needs in full.");
  });

  test("a file the chat already holds is not handed over again: only org.md was written", () => {
    const root = clone("claude", false);
    startContext(root, "claude");
    appendFileSync(join(root, MEMORY, "org.md"), "\n- Every release names its owner.\n");
    const context = startContext(root, "claude");
    expect(context).toContain("just now, after the instructions were read: org.md.");
    expect(context).not.toContain("<memory-file");
  });

  test("org.md written just now: the note carries AI-DLC's own rules once, before org.md", () => {
    const root = clone("claude", false);
    startContext(root, "claude");
    writeFileSync(join(root, MEMORY, "org.md"), "# Org-Level Rules\n\n## Way of Working\n\nKeep each change small.\n");
    const context = startContext(root, "claude");
    const rules = context.indexOf(`<memory-file path="${SECTION_LABEL(".claude")}">\n${agentRules()}</memory-file>`);
    const org = context.indexOf(`<memory-file path="${MEMORY}/org.md">`);
    expect(rules).toBeGreaterThan(-1);
    expect(org).toBeGreaterThan(rules);
    expect(context.split(AGENT_RULES).length - 1).toBe(1);
  });
});

describe("t-active-space-includes: doctor's fix for a copy that cannot be written", () => {
  // A child process: the entry word follows the harness the engine runs on.
  const fixLine = (root: string, harnessDir: string): string => {
    const utility = join(REPO_ROOT, "core", "tools", "aidlc-utility.ts");
    const script = `const { collectDoctorReport } = await import(${JSON.stringify(utility)});
const report = await collectDoctorReport(${JSON.stringify(root)});
console.log(JSON.stringify(report.checks.filter((row) => row.label.startsWith("active space method copy is behind"))));`;
    const child = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf-8",
      env: { ...process.env, AIDLC_HARNESS_DIR: harnessDir, AIDLC_HARNESS_NAME: harnessDir.slice(1) },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(child.status, child.stderr).toBe(0);
    const rows = JSON.parse(child.stdout.trim().split("\n").pop() ?? "[]") as { fix: string }[];
    expect(rows.length).toBe(1);
    return rows[0].fix;
  };

  test("names the entry word of the harness: $aidlc on Codex, /aidlc elsewhere", () => {
    const root = freshRoot();
    seedSpaces(root);
    mkdirSync(join(root, "aidlc", ".aidlc-engine"), { recursive: true });
    // A file where the copy's folder belongs, so the refresh cannot write it.
    writeFileSync(join(root, ...COPY.split("/")), "not a folder\n");
    expect(fixLine(root, ".codex")).toContain("then run $aidlc or");
    expect(fixLine(root, ".claude")).toContain("then run /aidlc or");
  });
});
