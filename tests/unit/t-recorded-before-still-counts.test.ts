// covers: function:sameWorkspaceSource, function:recordedSourceListingUnderCurrentBoundary, function:workspaceSourceChangedPaths, function:workspaceSourceState
// covers: subcommand:aidlc-orchestrate:next, subcommand:aidlc-orchestrate:report, subcommand:aidlc-log:answer, subcommand:aidlc-log:review
// covers: subcommand:aidlc-bolt:checkpoint, subcommand:aidlc-bolt:swarm-checkpoint, subcommand:aidlc-swarm:finalize
//
// An update can change which folders count as the person's code: a tool's own
// folder, such as .venv/ anywhere or vendor/ beside composer.json, leaves the
// source walk. What AI-DLC recorded before that update (an approved plan, a
// review, an approved Unit, a checked batch) was made with those files counted.
// These pin that such a record still counts where only such folders left the
// count, and that a real change is still named, alone.
//
// "Before the update" is a copy of the engine whose tables of left-out folders
// are emptied, so every older record here is written by the engine's
// own commands. The folders come from those tables: one that is added to them
// is covered here with no line of its own.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as audit from "../../dist/claude/.claude/tools/aidlc-audit.ts";
import * as lib from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import * as outputTree from "../../dist/claude/.claude/tools/aidlc-source-output-tree.ts";
import * as posture from "../../dist/claude/.claude/tools/aidlc-testing-posture.ts";
import {
  AIDLC_SRC, cleanupTestProject, createTestProject, FIXTURES_DIR, REPO_ROOT, resetAidlcEnv,
  runOrchestrateNext, seedAidlcMemory, seedBoltDag, seedBoltDagBatches, seededRecordDir, seededStateFile,
} from "../harness/fixtures.ts";
import { testGuardEnvironment } from "../harness/runner-profile.ts";
import * as swarmFixture from "../harness/swarm-checkpoint.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
resetAidlcEnv();

// ---- The engine of before the update, and the folders that left since ------

/** One engine: its folder, and its own modules for what a fixture writes itself. */
interface Release {
  src: string;
  lib: typeof lib;
  audit: typeof audit;
  posture: typeof posture;
  swarm: typeof swarmFixture;
}
const NOW: Release = { src: AIDLC_SRC, lib, audit, posture, swarm: swarmFixture };

const NAMES_TABLE = /(const SOURCE_FINGERPRINT_HARD_EXCLUDED_NAMES = \[)([^\]]*)(\] as const;)/;
const ROWS_TABLE =
  /(const SOURCE_FINGERPRINT_MANIFEST_DEPENDENCY_DIRS: ReadonlyMap<string, ReadonlySet<string>> = new Map\(\[)([\s\S]*?)(\r?\n\]\);)/;
const DOTNET_TABLE = /(const SOURCE_FINGERPRINT_DOTNET_OUTPUT_NAMES = new Set)\(\[[^\]]*\]\)/;
const NUGET_LINE = "  if (nugetOwnsPackages(names, dir)) owned.add(\"packages\");\n";
const quoted = (text: string): string[] => [...text.matchAll(/"([^"]+)"/g)].map((match) => match[1]);

const earlierRoot = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), "aidlc-earlier-")));
cpSync(join(REPO_ROOT, "dist", "claude"), join(earlierRoot, "dist", "claude"), { recursive: true });
for (const file of [
  "core/tools/aidlc-markdown.ts",
  ...["custom-harness", "fixtures", "swarm-checkpoint", "test-budget"].map((name) => `tests/harness/${name}.ts`),
]) {
  mkdirSync(dirname(join(earlierRoot, file)), { recursive: true });
  cpSync(join(REPO_ROOT, file), join(earlierRoot, file));
}
// The fixtures load the library from core/ too: the same emptied one.
writeFileSync(join(earlierRoot, "core", "tools", "aidlc-lib.ts"), "export * from \"../../dist/claude/.claude/tools/aidlc-lib.ts\";\n");
const earlierSrc = join(earlierRoot, "dist", "claude", ".claude");
const earlierLib = join(earlierSrc, "tools", "aidlc-lib.ts");
const libText = readFileSync(earlierLib, "utf-8");
const namesTable = NAMES_TABLE.exec(libText);
const rowsTable = ROWS_TABLE.exec(libText);
if (namesTable === null || rowsTable === null || !DOTNET_TABLE.test(libText) || !libText.includes(NUGET_LINE)) throw new Error("the walk's tables of left-out folders are not where this file reads them");
writeFileSync(earlierLib, libText.replace(NAMES_TABLE, "$1\".git\"$3").replace(ROWS_TABLE, "$1$3").replace(DOTNET_TABLE, "$1<string>()").replace(NUGET_LINE, ""));

interface Folder {
  dir: string;
  /** The file that makes it a tool's folder, beside it; null when its name alone does. */
  manifest: string | null;
}
const NAMES: readonly Folder[] = quoted(namesTable[2]).filter((dir) => dir !== ".git").map((dir) => ({ dir, manifest: null }));
const ROWS: readonly Folder[] = rowsTable[2].split("new Set(").slice(1).flatMap((dirs, index) => {
  const manifest = quoted(rowsTable[2].split("new Set(")[index]).at(-1) as string;
  return quoted(dirs.slice(0, dirs.indexOf("]"))).map((dir) => ({ dir, manifest }));
});
const FOLDERS = [...NAMES, ...ROWS];
/** .NET's own outputs, which the walk leaves out by a line of their own. */
const DOTNET: readonly Folder[] = quoted((DOTNET_TABLE.exec(libText) as RegExpExecArray)[0]).map((dir) => ({ dir, manifest: "Svc.csproj" }));

const load = async (path: string): Promise<unknown> => import(pathToFileURL(join(earlierRoot, path)).href);
const BEFORE: Release = {
  src: earlierSrc,
  lib: await load("dist/claude/.claude/tools/aidlc-lib.ts") as typeof lib,
  audit: await load("dist/claude/.claude/tools/aidlc-audit.ts") as typeof audit,
  posture: await load("dist/claude/.claude/tools/aidlc-testing-posture.ts") as typeof posture,
  swarm: await load("tests/harness/swarm-checkpoint.ts") as typeof swarmFixture,
};

const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
  BEFORE.swarm.cleanupCheckpointFixtures();
});
afterAll(() => rmSync(earlierRoot, { recursive: true, force: true }));

// ---- What stands in a project ----------------------------------------------

const STAGE = "code-generation";
const REVIEWER = "aidlc-architecture-reviewer-agent";
const REGISTRY = ".aidlc-source-paths.json";
const registering = (...paths: string[]): string => `${JSON.stringify({ version: 1, paths })}\n`;

function put(root: string, path: string, body: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
function putAll(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, body] of Object.entries(files)) put(root, path, body);
}
/** Each folder with a file of its tool's in it, beside its manifest, under `at`. */
function toolFolders(at: string, folders: readonly Folder[] = FOLDERS): Record<string, string> {
  const files: Record<string, string> = {};
  for (const { dir, manifest } of folders) {
    if (manifest !== null) files[`${at}/${manifest}`] = "// manifest\n";
    files[`${at}/${dir}/made.txt`] = "made by a tool\n";
  }
  return files;
}
/** The tools ran since: each wrote its file anew and added one. */
function toolsRan(root: string, at: string, folders: readonly Folder[] = FOLDERS): void {
  for (const { dir } of folders) {
    put(root, `${at}/${dir}/made.txt`, "made again\n");
    put(root, `${at}/${dir}/more.txt`, "made since\n");
  }
}

/** A project with work under way in it, so what is recorded has a place. */
function workspace(): string {
  const project = createTestProject();
  created.push(project);
  cpSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), seededStateFile(project));
  return project;
}
function git(dir: string, ...args: string[]): void {
  const said = spawnSync("git", ["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.autocrlf=false", ...args], { encoding: "utf-8" });
  expect(said.status, said.stderr).toBe(0);
}
function commitAll(dir: string): void {
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "one");
}

// ---- The recorded value and the list kept with it --------------------------

type State = { fingerprint: string; listing: Map<string, string> };
function source(project: string, release: Release = NOW): State {
  const state = release.lib.workspaceSourceState(project);
  if (state === null) throw new Error(`the source did not bind: ${JSON.stringify(release.lib.lastWorkspaceSourceFailure())}`);
  return state;
}
/** The value and its list as `release` records them for the project as it is now. */
function recorded(project: string, release: Release = BEFORE): State {
  const state = source(project, release);
  expect(release.lib.writeWorkspaceSourceSnapshot(project, STAGE, state)).toBe(true);
  return state;
}
const stands = (project: string, before: State): boolean => lib.sameWorkspaceSource(before.fingerprint, source(project).fingerprint);
const named = (project: string, before: State): string[] | null =>
  lib.workspaceSourceChangedPaths(project, STAGE, before.fingerprint, source(project));

describe("a value recorded before a folder left the count", () => {
  test("the tables give both kinds, and the engine of before counts every one of their folders", () => {
    expect(NAMES.map(({ dir }) => dir)).toEqual(expect.arrayContaining([".venv", "node_modules"]));
    expect(ROWS).toEqual(expect.arrayContaining([
      { dir: "vendor", manifest: "composer.json" }, { dir: "deps", manifest: "mix.exs" }, { dir: "_build", manifest: "mix.exs" },
    ]));
    const project = workspace();
    const files = toolFolders("app");
    putAll(project, files);
    const manifests = Object.keys(files).filter((path) => !path.endsWith("/made.txt"));
    expect(lib.renderSourcePathKeys(source(project, BEFORE).listing.keys())).toEqual(Object.keys(files).sort());
    expect(lib.renderSourcePathKeys(source(project).listing.keys())).toEqual(manifests.sort());
  });

  test.each(FOLDERS.map((folder): [string, Folder] => [
    folder.manifest === null ? `${folder.dir}/` : `${folder.dir}/ beside ${folder.manifest}`, folder,
  ]))("%s: it stands, whatever the tool did there since, until the person changes a file", (_title, folder) => {
    const project = workspace();
    putAll(project, { "app/main.ts": "export const main = 1;\n", ...toolFolders("app", [folder]) });
    const before = recorded(project);
    expect(stands(project, before)).toBe(true);
    expect(named(project, before)).toEqual([]);
    toolsRan(project, "app", [folder]);
    rmSync(join(project, "app", folder.dir, "made.txt"));
    expect(stands(project, before)).toBe(true);
    expect(named(project, before)).toEqual([]);
    put(project, "app/main.ts", "export const main = 2;\n");
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual(["app/main.ts"]);
  });

  test("a file the person added, and one they deleted, are named alone", () => {
    const project = workspace();
    putAll(project, { "app/main.ts": "export const main = 1;\n", "app/old.ts": "export const old = 1;\n", ...toolFolders("app") });
    const before = recorded(project);
    put(project, "app/new.ts", "export const fresh = 1;\n");
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual(["app/new.ts"]);
    rmSync(join(project, "app/old.ts"));
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual(["app/new.ts", "app/old.ts"]);
  });

  test("a repository inside whose commit moved, its files as they were, is no change", () => {
    const project = workspace();
    putAll(project, toolFolders("app"));
    put(project, "app/lib/index.ts", "export const lib = 1;\n");
    commitAll(join(project, "app/lib"));
    const before = recorded(project);
    expect([...before.listing.values()].some((entry) => entry.startsWith("160000 "))).toBe(true);
    git(join(project, "app/lib"), "commit", "-qm", "two", "--allow-empty");
    expect(stands(project, before)).toBe(true);
  });

  test("a folder that is a link leaves the count with what lies behind it; a plain file of that name does not", () => {
    const project = workspace();
    const shared = workspace();
    const name = NAMES.at(-1) as Folder;
    const row = ROWS.at(-1) as Folder;
    putAll(project, { "app/main.ts": "export const main = 1;\n", [`app/${row.manifest}`]: "// manifest\n", [`lib/${name.dir}`]: "mine\n" });
    for (const { dir } of [name, row]) {
      put(shared, `${dir}/run.txt`, "made by a tool\n");
      symlinkSync(join(shared, dir), join(project, "app", dir), process.platform === "win32" ? "junction" : "dir");
    }
    const before = recorded(project);
    for (const { dir } of [name, row]) {
      expect(before.listing.has(`\0app/${dir}@target/run.txt`)).toBe(true);
      put(shared, `${dir}/run.txt`, "made again\n");
    }
    expect(stands(project, before)).toBe(true);
    rmSync(join(project, "lib", name.dir));
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual([`lib/${name.dir}`]);
  });

  test("a folder that is a link whose target is gone leaves the count as well", () => {
    const project = workspace();
    const shared = workspace();
    const { dir } = NAMES.at(-1) as Folder;
    put(project, "app/main.ts", "export const main = 1;\n");
    mkdirSync(join(shared, dir));
    mkdirSync(join(project, "app"), { recursive: true });
    symlinkSync(join(shared, dir), join(project, "app", dir), process.platform === "win32" ? "junction" : "dir");
    rmSync(join(shared, dir), { recursive: true });
    const before = recorded(project);
    expect(before.listing.get(`\0app/${dir}@target`)).toMatch(/^000000 /);
    expect(stands(project, before)).toBe(true);
    expect(named(project, before)).toEqual([]);
  });

  // .NET's own outputs left the count earlier, and one walk still reads them as that release did.
  test(".NET's bin/ and obj/, a link in them too: it stands after a rebuild, with no second walk; a registered file deleted there is named", () => {
    const project = workspace();
    const shared = workspace();
    put(shared, "packs/ref.dll", "a reference\n");
    putAll(project, {
      "svc/Svc.csproj": "<Project />\r\n", "svc/Program.cs": "class Program {}\r\n",
      "svc/bin/run.sh": "echo 1\n", [REGISTRY]: registering("svc/bin/run.sh"),
      "svc/bin/Debug/Svc.dll": "built\n", "svc/obj/project.assets.json": "{}\n",
    });
    symlinkSync(join(shared, "packs"), join(project, "svc", "obj", "packs"), process.platform === "win32" ? "junction" : "dir");
    const before = recorded(project);
    expect(before.listing.has("\0svc/obj/packs@target/ref.dll")).toBe(true);
    put(project, "svc/bin/Debug/Svc.dll", "built again\n");
    const trace = join(project, "aidlc", "walks.txt");
    const saved = process.env.AIDLC_TEST_SOURCE_WALK_TRACE;
    process.env.AIDLC_TEST_SOURCE_WALK_TRACE = trace;
    try {
      expect(stands(project, before)).toBe(true);
      expect(readFileSync(trace, "utf-8").trim().split("\n")).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.AIDLC_TEST_SOURCE_WALK_TRACE;
      else process.env.AIDLC_TEST_SOURCE_WALK_TRACE = saved;
    }
    rmSync(join(project, "svc/bin/run.sh"));
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual(["svc/bin/run.sh"]);
  });

  test("Windows line endings: a record of the raw bytes stands too", () => {
    const project = workspace();
    putAll(project, { "app/main.ts": "export const main = 1;\r\n", ...toolFolders("app") });
    const state = source(project, BEFORE);
    // As recorded before line endings were read as LF, in the value and in the list.
    const before: State = {
      fingerprint: BEFORE.lib.rawFingerprintForm(state.fingerprint) as string,
      listing: new Map([...state.listing].map(([key, entry]) => [key, BEFORE.lib.rawFingerprintForm(entry) ?? entry])),
    };
    expect(before.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(before.listing.get("\0app/main.ts")).not.toBe(state.listing.get("\0app/main.ts"));
    expect(BEFORE.lib.writeWorkspaceSourceSnapshot(project, STAGE, before)).toBe(true);
    expect(stands(project, before)).toBe(true);
    put(project, "app/main.ts", "export const main = 2;\r\n");
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual(["app/main.ts"]);
  });

  describe("several repositories", () => {
    const row = ROWS[0];
    function repositories(): string {
      const project = workspace();
      const registry = join(project, "aidlc", "spaces", "default", "intents", "intents.json");
      const entries = JSON.parse(readFileSync(registry, "utf-8"));
      entries[0].repos = ["api", "web"];
      writeFileSync(registry, JSON.stringify(entries));
      for (const repo of ["api", "web"]) {
        putAll(project, {
          [`${repo}/main.ts`]: `export const ${repo} = 1;\n`,
          [`${repo}/${REGISTRY}`]: registering(`${row.dir}/ours.txt`),
          ...toolFolders(repo),
          [`${repo}/${row.dir}/ours.txt`]: "written by the team\n",
        });
        commitAll(join(project, repo));
      }
      return project;
    }

    test("each with folders of its own: it stands, and the person's file is named with its repository", () => {
      const project = repositories();
      const before = recorded(project);
      expect(stands(project, before)).toBe(true);
      put(project, "web/main.ts", "export const web = 2;\n");
      expect(stands(project, before)).toBe(false);
      expect(named(project, before)).toEqual(["web/main.ts"]);
    });

    test("one's registry changed since: only that one's folder is still compared", () => {
      const project = repositories();
      const before = recorded(project);
      put(project, `api/${REGISTRY}`, registering(`${row.dir}/ours.txt`, "generated/client.ts"));
      expect(stands(project, before)).toBe(false);
      const changed = named(project, before) as string[];
      expect(changed).toContain(`api/${REGISTRY}`);
      expect(changed).toContain(`api/${row.dir}/made.txt`);
      expect(changed.filter((path) => path.startsWith("web/"))).toEqual([]);
    });
  });

  test("a checkout beside the project, recorded with it: it stands, and the person's file there is named", () => {
    const project = workspace();
    const beside = workspace();
    putAll(beside, { "main.ts": "export const main = 1;\n", ...toolFolders("app") });
    // The project's own registry names the same path in the project, not in the checkout, which has none.
    putAll(project, { "main.ts": "export const main = 1;\n", [REGISTRY]: registering(`app/${ROWS[0].dir}/made.txt`) });
    lib.writeRecordedSourceCheckouts(project, [{ label: "service", path: "../service", real: realpathSync(beside) }]);
    const before = recorded(project);
    expect([...before.listing.keys()].some((key) => key.includes("service@checkout/app/"))).toBe(true);
    expect(stands(project, before)).toBe(true);
    put(beside, "main.ts", "export const main = 2;\n");
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toHaveLength(1);
  });
});

// NuGet's packages/ has no manifest of one name that a table could hold, so it has cases of its own.
const NUGET: ReadonlyArray<readonly [shape: string, at: string, marker: Readonly<Record<string, string>>]> = [
  ["beside a packages.config", "legacy", { "legacy/packages.config": "<packages />\n" }],
  ["beside a solution", "suite", { "suite/App.sln": "Microsoft Visual Studio Solution File\n" }],
  ["inside a .nuget/ folder", "tools/.nuget", {}],
];
/** A restored package in each such folder under `at`. */
function nugetFolders(at: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [, dir, marker] of NUGET) {
    for (const [path, body] of Object.entries(marker)) files[`${at}/${path}`] = body;
    files[`${at}/${dir}/packages/Lib.1.0.0/Lib.1.0.0.nupkg`] = "restored\n";
    files[`${at}/${dir}/packages/Lib.1.0.0/lib/Lib.dll`] = "restored\n";
  }
  return files;
}

describe("NuGet's packages/, recorded before it left the count", () => {
  test.each(NUGET)("%s: it stands after another restore; a file the team registered in it and deleted since is named", (_shape, at) => {
    const ours = `app/${at}/packages/ours/readme.txt`;
    const made = `app/${at}/packages/Lib.1.0.0/lib/Lib.dll`;
    const project = workspace();
    putAll(project, { "app/main.cs": "class Program {}\n", ...nugetFolders("app"), [ours]: "written by the team\n", [REGISTRY]: registering(ours) });
    const before = recorded(project);
    expect([before.listing.has(`\0${made}`), source(project).listing.has(`\0${made}`)]).toEqual([true, false]);
    put(project, made, "restored again\n");
    expect(stands(project, before)).toBe(true);
    expect(named(project, before)).toEqual([]);
    rmSync(join(project, ours));
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual([ours]);
  });

  // The folder was the project's own when it was recorded: the marker is the person's step, not the update's.
  test.each(NUGET.slice(0, 2))("%s put there since the record: the folder is compared as recorded", (_shape, at, marker) => {
    const restored = ["Lib.1.0.0.nupkg", "lib/Lib.dll"].map((file) => `app/${at}/packages/Lib.1.0.0/${file}`);
    const project = workspace();
    putAll(project, { "app/main.cs": "class Program {}\n" });
    for (const path of restored) put(project, path, "restored\n");
    const before = recorded(project);
    for (const [path, body] of Object.entries(marker)) put(project, `app/${path}`, body);
    expect(source(project).listing.has(`\0${restored[0]}`)).toBe(false);
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toEqual([...restored, ...Object.keys(marker).map((path) => `app/${path}`)].sort());
  });
});

// Each of these is so without the rule above and has to stay so with it.
describe("what a value recorded before never passes over", () => {
  const row = ROWS[0];
  const manifest = `app/${row.manifest}`;
  const made = `app/${row.dir}/made.txt`;
  const ours = `app/${row.dir}/ours.txt`;
  const registered = (): string => {
    const project = workspace();
    putAll(project, {
      "app/main.ts": "export const main = 1;\n", ...toolFolders("app", [row]),
      [ours]: "written by the team\n", [REGISTRY]: registering(ours),
    });
    return project;
  };

  test.each([
    ["changed", (project: string) => put(project, ours, "rewritten by the team\n")],
    ["deleted", (project: string) => rmSync(join(project, ours))],
  ] as const)("a file the team registered in such a folder, %s since: recorded before the update and after it", (_what, change) => {
    for (const release of [BEFORE, NOW]) {
      const project = registered();
      const before = recorded(project, release);
      change(project);
      expect(stands(project, before)).toBe(false);
      expect(named(project, before)).toContain(ours);
    }
  });

  test("a repository inside whose commit moved, recorded after the update, is no change", () => {
    const project = workspace();
    put(project, "app/lib/index.ts", "export const lib = 1;\n");
    commitAll(join(project, "app/lib"));
    const before = recorded(project, NOW);
    git(join(project, "app/lib"), "commit", "-qm", "two", "--allow-empty");
    expect(stands(project, before)).toBe(true);
    put(project, "app/lib/index.ts", "export const lib = 2;\n");
    expect(stands(project, before)).toBe(false);
  });

  test("the manifest came after the record, or went: it was the person's step that moved the folder", () => {
    const came = workspace();
    putAll(came, { "app/main.ts": "export const main = 1;\n", [made]: "the person's own\n" });
    const source = recorded(came);
    put(came, manifest, "// manifest\n");
    expect(stands(came, source)).toBe(false);
    expect(named(came, source)).toEqual([manifest, made].sort());

    const went = workspace();
    putAll(went, { "app/main.ts": "export const main = 1;\n", ...toolFolders("app", [row]) });
    const dependency = recorded(went);
    rmSync(join(went, manifest));
    expect(stands(went, dependency)).toBe(false);
    expect(named(went, dependency)).toEqual([manifest]);
  });

  test("the registry changed since, or went: the folder is compared as recorded", () => {
    for (const body of [registering(ours, "generated/client.ts"), null]) {
      const project = registered();
      const before = recorded(project);
      if (body === null) rmSync(join(project, REGISTRY));
      else put(project, REGISTRY, body);
      expect(stands(project, before)).toBe(false);
      expect(named(project, before)).toEqual(expect.arrayContaining([REGISTRY, made]));
    }
  });

  // Every walk of this process says what its registry registers. A listing with one that no walk here read does not say it.
  test("a .NET output, today's listing with a registry no walk here read: compared as recorded", () => {
    const project = "\0svc/Svc.csproj";
    const made = "\0svc/obj/made.txt";
    const current = new Map([[project, "100644 a"], [`\0${REGISTRY}`, "100644 no walk read this one"]]);
    const kept = (): boolean => outputTree.listingUnderBoundary(new Map([[project, "100644 a"], [made, "100644 b"]]), current, () => null).has(made);
    expect(kept()).toBe(true);
    current.delete(`\0${REGISTRY}`);
    expect(kept()).toBe(false);
  });

  test("no list, a damaged one, one that lost the folder's lines, and a value that says the source could not be read", () => {
    const project = workspace();
    putAll(project, { "app/main.ts": "export const main = 1;\n", ...toolFolders("app") });
    const before = recorded(project);
    const kept = (readdirSync(seededRecordDir(project), { recursive: true }) as string[])
      .filter((path) => path.endsWith(`workspace-${before.fingerprint.slice(0, 12)}.tsv`)).map((path) => join(seededRecordDir(project), path));
    expect(kept).toHaveLength(1);
    const text = readFileSync(kept[0], "utf-8");
    const lines = text.split("\n");
    for (const damaged of [
      text.slice(0, text.length / 2),
      text.replace(before.fingerprint, "0".repeat(64)),
      lines.filter((line) => !line.includes("app/main.ts")).join("\n"),
      lines.filter((line) => !line.includes("made.txt")).join("\n"),
    ]) {
      expect(damaged).not.toBe(text);
      writeFileSync(kept[0], damaged);
      expect(stands(project, before)).toBe(false);
    }
    rmSync(kept[0]);
    expect(stands(project, before)).toBe(false);
    expect(named(project, before)).toBeNull();
    expect(lib.sameWorkspaceSource(lib.UNBINDABLE_FINGERPRINT, source(project).fingerprint)).toBe(false);
  });
});

// ---- The next step after the update, through the engine's commands ---------

type Policy = "off" | "relaxed" | "strict";
const POLICY: Readonly<Record<Policy, string>> = { off: "off (from scope poc)", relaxed: "relaxed (set by you)", strict: "strict (set by you)" };
const POLICIES: Policy[] = ["off", "relaxed", "strict"];
interface Said { code: number; text: string }

function run(release: Release, project: string, tool: string, args: string[], input?: unknown): Said {
  const result = spawnSync(process.execPath, [join(release.src, "tools", tool), ...args], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    cwd: project,
    encoding: "utf-8",
    env: {
      ...testGuardEnvironment(process.env, "production"),
      AIDLC_UNATTENDED: "0",
      AIDLC_PROJECT_DIR: project,
      CLAUDE_PROJECT_DIR: project,
      // Not the subject: the checks of the made documents and the summary question.
      AIDLC_DISABLE_SENSORS: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    },
    ...(input === undefined ? {} : { input: JSON.stringify({ session_id: "01995000-7a11-7000-8000-000000000003", cwd: project, ...input }) }),
  });
  return { code: result.status ?? -1, text: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}
function ok(said: Said): string {
  expect(said.code, said.text).toBe(0);
  return said.text;
}
const next = (release: Release, project: string): string =>
  ok(run(release, project, "aidlc-orchestrate.ts", ["next", "--project-dir", project]));
const says = (release: Release, project: string, prompt: string): string =>
  ok(run(release, project, "aidlc.ts", ["engine", "hook", "record-human-turn"], { hook_event_name: "UserPromptSubmit", prompt }));
const approvesPlan = (release: Release, project: string): string => {
  says(release, project, "approve");
  return ok(run(release, project, "aidlc-log.ts", ["answer", "--stage", STAGE, "--checkpoint", "plan-approval", "--details", "Approve Plan", "--project-dir", project]));
};
const review = (release: Release, project: string, ...verdict: string[]): Said =>
  run(release, project, "aidlc-log.ts", ["review", "--stage", STAGE, "--reviewer", REVIEWER, "--iteration", "1", ...verdict, "--project-dir", project]);
const report = (project: string, ...args: string[]): string =>
  ok(run(NOW, project, "aidlc-orchestrate.ts", ["report", "--stage", STAGE, ...args, "--project-dir", project]));
const begins = (release: Release, project: string): string =>
  ok(run(release, project, "aidlc-testing-posture.ts", ["begin", "--stage-level", "--project-dir", project]));
const firstWrite = (project: string): string =>
  ok(run(NOW, project, "aidlc.ts", ["engine", "hook", "guard-tool-call"], {
    hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: join(project, "src/made.ts"), content: "export const made = 1;\n" },
  }));
const events = (project: string): string[] => lib.readAuditShardEvents(project).map((row) => row.event);
const personChanges = (project: string): void => put(project, "src/base.ts", "export const base = false;\n");

interface Started {
  release?: Release;
  /** Git leaves the tools' folders out, as most projects have it. */
  ignored?: boolean;
  files?: Readonly<Record<string, string>>;
  link?: (project: string) => void;
}
/** Code Generation began with the tools' folders in the project; its plan is written and not asked about yet. */
function planned(policy: Policy, { release = BEFORE, ignored = true, files = toolFolders("web"), link }: Started = {}): string {
  const project = workspace();
  cpSync(join(REPO_ROOT, "dist", "claude", "aidlc"), join(project, "aidlc"), { recursive: true });
  const state = readFileSync(join(FIXTURES_DIR, "state-brownfield-feature.md"), "utf-8")
    .replace("- **Scope**: feature", "- **Scope**: poc")
    .replace("- **Change Control**: strict (from scope feature)", `- **Guard Policy**: ${POLICY[policy]}\n- **Plan Approval**: on (set by you)`)
    .replace(/^- \[[ xSR?-]\] code-generation(\s+\S\s+)EXECUTE$/m, "- [-] code-generation$1EXECUTE")
    .replace(/^- \*\*Current Stage\*\*:.*$/m, `- **Current Stage**: ${STAGE}`);
  expect(state).toContain("- **Plan Approval**: on (set by you)");
  writeFileSync(seededStateFile(project), state);
  putAll(project, {
    "src/base.ts": "export const base = true;\n",
    ".gitignore": ["aidlc/", ...(ignored ? FOLDERS.map(({ dir }) => `${dir}/`) : []), ""].join("\n"),
  });
  commitAll(project);
  putAll(project, files);
  link?.(project);
  const dir = join(seededRecordDir(project), "construction", STAGE);
  put(dir, "code-generation-plan.md",
    "# Code Generation Plan\n\n## Summary\n\n- Builds: one small file\n- Touches: `src/made.ts`\n\n## Steps\n\n- [ ] Step 1: write `src/made.ts`\n\n" +
    release.posture.renderTestingContract(release.posture.resolveTestingPosture(project)));
  put(dir, "unit-test-instructions.md", "# Unit Test Instructions\n\nRun `bun test src/made.test.ts`.\n");
  const start = release.lib.writeBaselineSourceSnapshot(project, STAGE, source(project, release).listing);
  release.audit.appendAuditEntry("WORKFLOW_STARTED", { Scope: "poc", "Source Baseline": start }, project);
  release.audit.appendAuditEntry("STAGE_STARTED", { Stage: STAGE, Agent: "aidlc-developer-agent", "Source Baseline": start }, project);
  says(release, project, "go on");
  return project;
}
/** That project with the plan question on the screen. */
function asked(policy: Policy, started: Started = {}): string {
  const project = planned(policy, started);
  expect(next(started.release ?? BEFORE, project)).toContain("plan-approval");
  return project;
}
/** That project once the person approved the plan. */
function approved(policy: Policy, started: Started = {}): string {
  const project = asked(policy, started);
  approvesPlan(started.release ?? BEFORE, project);
  return project;
}
/** Built, its review asked for, and the reviewer has written it. */
function built(policy: Policy, started: Started = {}): string {
  const release = started.release ?? BEFORE;
  const project = approved(policy, started);
  next(release, project);
  begins(release, project);
  put(project, "src/made.ts", "export const made = 1;\n");
  const dir = join(seededRecordDir(project), "construction", STAGE);
  put(dir, "code-generation-plan.md", readFileSync(join(dir, "code-generation-plan.md"), "utf-8").replace("- [ ] Step 1", "- [x] Step 1"));
  put(dir, "code-summary.md", "# Code Summary\n\n- `src/made.ts` written.\n");
  put(dir, "traceability.json", "{}\n");
  const slot = /have it write (\S+\.review\.md):/.exec(ok(review(release, project)))?.[1] as string;
  put(project, slot, `## Review\n\n**Verdict:** READY\n**Reviewer:** ${REVIEWER}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
  return project;
}

/** No file of a tool's named (they all lie under web/ or .fvm/), and nothing called changed or deleted. */
function quiet(text: string): void {
  // The builder's own note of what stood there when the work started: as true after the update as before it.
  const said = text.replaceAll(/These files were in this project before this work started and are the person's: .*?(?: Leave them as they are)/g, "");
  expect(said).not.toMatch(/web\/|\.fvm\/|changed since this plan was approved|Already changed before you approved|changed after the .* review|The build (?:changed|deleted)/);
}
/** One Approve closes the stage, with nothing said and nothing asked again. */
function closes(project: string): void {
  quiet(`${next(NOW, project)}${report(project, "--result", "awaiting-approval")}${next(NOW, project)}`);
  says(NOW, project, "Approve");
  quiet(report(project, "--result", "approved", "--user-input", "Approve"));
  expect(events(project)).toContain("STAGE_COMPLETED");
  expect(events(project)).not.toContain("CHANGE_ACCEPTED");
}

describe("a plan approved before the update, built after it", () => {
  test.each(POLICIES)("Guard Policy %s: it builds with nothing said, and a build cut off still knows what it wrote", (policy) => {
    const project = approved(policy);
    quiet(`${next(NOW, project)}${firstWrite(project)}${begins(NOW, project)}`);
    expect(events(project)).not.toContain("CHANGE_ACCEPTED");
    put(project, "src/made.ts", "export const made = 1;\n");
    expect(next(NOW, project)).toContain("Picking up the code: the only step wrote its files, checking them.");
  });

  test.each(["off", "strict"] as const)("Guard Policy %s: the person's own change is named alone", (policy) => {
    const project = approved(policy, { ignored: false });
    personChanges(project);
    expect(`${next(NOW, project)}${firstWrite(project)}`)
      .toContain("1 file changed since this plan was approved: src/base.ts. Building the code now.");
  });
});

describe("the plan question, asked before the update or after it", () => {
  // So without the rule above, and it has to stay so with it.
  test.each(POLICIES)("Guard Policy %s: a question on the screen takes its answer, and the build goes on", (policy) => {
    const project = asked(policy);
    quiet(`${approvesPlan(NOW, project)}${next(NOW, project)}${firstWrite(project)}`);
    expect(events(project)).not.toContain("CHANGE_ACCEPTED");
  });

  // An older Kiro IDE window shows the question in its picker, which records it and its answer apart.
  test.each(["relaxed", "strict"] as const)("Guard Policy %s: a question in the picker of an older Kiro IDE window takes its answer", (policy) => {
    const { fixtureWithSource, plan, runCheckpointTool } = BEFORE.swarm;
    const project = fixtureWithSource((code) => putAll(code, toolFolders("web")), ["alpha"], policy);
    const questions = plan(project, "alpha", "second");
    const session = "older-window";
    BEFORE.audit.appendAuditEntry("SESSION_STARTED", { Session: session, Source: "an older Kiro IDE window" }, project);
    const identity = ["--project-dir", project, "--stage", STAGE, "--checkpoint", "plan-approval", "--unit", "alpha", "--questions-file", questions, "--session", session];
    const shown = runCheckpointTool(project, "tools/aidlc-log.ts", ["decision", ...identity, "--decision", "Approve this exact plan?", "--options", "Approve Plan,Request Changes"]);
    expect(shown.code, shown.err).toBe(0);
    NOW.swarm.humanChoice(project, "Approve Plan", session);
    writeFileSync(questions, readFileSync(questions, "utf-8").replace(/^\[Answer\]:.*$/m, "[Answer]: Approve Plan"));
    const taken = NOW.swarm.runCheckpointTool(project, "tools/aidlc-log.ts", ["answer", ...identity, "--details", "Approve Plan"]);
    expect(taken.code, `${taken.out}${taken.err}`).toBe(0);
    quiet(`${taken.out}${taken.err}`);
    expect(events(project)).not.toContain("CHANGE_ACCEPTED");
  });

  test.each([
    ["nothing changed since the stage began", () => {}, []],
    ["the person changed a file since", personChanges, ["Already changed before you approved: src/base.ts."]],
  ] as const)("%s: a question asked after it names no tool's file", (_what, change, lines) => {
    const project = planned("strict", { ignored: false });
    change(project);
    const question = next(NOW, project);
    expect(question).toContain("plan-approval");
    expect([...new Set(question.match(/Already changed before you approved[^"\\]*/g) ?? [])]).toEqual([...lines]);
  });
});

describe("a review asked for or done before the update", () => {
  test.each([["off", true], ["strict", true], ["strict", false]] as const)("Guard Policy %s, folders ignored by git %p: its verdict is taken after it, and one Approve closes the stage", (policy, ignored) => {
    const project = built(policy, { ignored });
    ok(review(NOW, project, "--verdict", "READY"));
    closes(project);
  });

  test.each([["off", false], ["relaxed", true], ["strict", true], ["strict", false]] as const)(
    "Guard Policy %s, folders ignored by git %p: done and at the gate, one Approve closes the stage", (policy, ignored) => {
      const project = built(policy, { ignored });
      ok(review(BEFORE, project, "--verdict", "READY"));
      toolsRan(project, "web");
      closes(project);
    });

  test("the person's change after it is named alone at the gate", () => {
    const project = built("off", { ignored: false });
    ok(review(BEFORE, project, "--verdict", "READY"));
    personChanges(project);
    next(NOW, project);
    const gate = report(project, "--result", "awaiting-approval");
    expect(gate).toContain("src/base.ts changed after the Code Generation review; carrying on.");
    expect(gate).not.toContain("web/");
  });

  test("a small shared Flutter SDK behind a link, strict: one Approve closes the stage", () => {
    const sdk = join(workspace(), "sdk");
    putAll(sdk, { "bin/flutter": "#!/bin/sh\n", "version": "3.24.0\n" });
    const project = built("strict", {
      files: { "app/pubspec.yaml": "name: app\n", ".fvm/fvm_config.json": "{\"flutterSdkVersion\":\"3.24.0\"}\n" },
      link: (root) => symlinkSync(sdk, join(root, ".fvm", "flutter_sdk"), process.platform === "win32" ? "junction" : "dir"),
    });
    ok(review(BEFORE, project, "--verdict", "READY"));
    closes(project);
  });
});

// So without the rule above, and it has to stay so with it.
describe("a file the team registered in a tool's folder and deleted while work is open", () => {
  const row = ROWS[0];
  const ours = `app/${row.dir}/ours.txt`;
  const files = { ...toolFolders("app", [row]), [ours]: "written by the team\n", [REGISTRY]: registering(ours) };

  test.each([["before", () => BEFORE], ["after", () => NOW]] as const)("work begun %s the update: the build names it, and strict refuses the verdict", (_when, begun) => {
    const plan = approved("off", { release: begun(), files });
    rmSync(join(plan, ours));
    expect(`${next(NOW, plan)}${firstWrite(plan)}`).toMatch(new RegExp(`changed since this plan was approved: [^"]*${ours}`));

    const reviewed = built("strict", { release: begun(), files });
    rmSync(join(reviewed, ours));
    const verdict = review(NOW, reviewed, "--verdict", "READY");
    expect(verdict.code).not.toBe(0);
    expect(verdict.text).toContain("workspace source changed after REVIEW_REQUESTED");
  });
});

test("a plan approved before the update with NuGet's packages/ in the project: it builds with nothing said", () => {
  const project = approved("off", { files: nugetFolders("app") });
  quiet(`${next(NOW, project)}${firstWrite(project)}`);
  expect(events(project)).not.toContain("CHANGE_ACCEPTED");
});

test.each([["before", () => BEFORE], ["after", () => NOW]] as const)("a file the team registered in NuGet's packages/ and deleted, work begun %s the update: the build names it, and strict refuses the verdict", (_when, begun) => {
  const ours = "app/legacy/packages/ours/readme.txt";
  const files = { ...nugetFolders("app"), [ours]: "written by the team\n", [REGISTRY]: registering(ours) };
  const plan = approved("off", { release: begun(), files });
  rmSync(join(plan, ours));
  expect(`${next(NOW, plan)}${firstWrite(plan)}`).toContain(`1 file changed since this plan was approved: ${ours}.`);

  const reviewed = built("strict", { release: begun(), files });
  rmSync(join(reviewed, ours));
  const verdict = review(NOW, reviewed, "--verdict", "READY");
  expect(verdict.code).not.toBe(0);
  expect(verdict.text).toContain("workspace source changed after REVIEW_REQUESTED");
});

// ---- Units built one after the other ---------------------------------------

const UNIT_STAGES = ["functional-design", "nfr-requirements", "nfr-design", "infrastructure-design", STAGE];
// The state file's separator between a stage slug and its action.
const SEPARATOR = "\u2014";

function unitTool(release: Release, project: string, name: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const said = spawnSync(process.execPath, [join(release.src, "tools", `aidlc-${name}.ts`), ...args, "--project-dir", project],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env });
  expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);
  return said.stdout;
}
function unitHuman(release: Release, project: string, prompt: string, session: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env, AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project };
  delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
  delete env.AIDLC_UNATTENDED;
  const said = spawnSync(process.execPath, [join(release.src, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", cwd: project, env,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt }),
  });
  expect(said.status, `${said.stdout}${said.stderr}`).toBe(0);
}

/** Two Units in the classic scope, each approved at its own checkpoint. */
function twoUnits(policy: Policy, reviews: "advisory" | "none"): string {
  const project = workspace();
  seedAidlcMemory(project);
  writeFileSync(seededStateFile(project), `# AI-DLC State Tracking
## Project Information
- **Project**: Units over an update
- **Project Type**: Greenfield
- **Project Type Source**: you
- **Scope**: classic
- **State Version**: 8
## Runtime State
- **Revision Count**: 0
- **Skeleton Stance**: off
- **Construction Iteration**: unit-major
- **Construction Checkpoints**: enabled
- **Construction Execution**: serial
- **Construction Autonomy Mode**: gated
- **Review Override**: ${reviews}
- **Guard Policy**: ${policy === "off" ? "off (from scope classic)" : POLICY[policy]}
## Scope Configuration
- **Stages to Execute**: all
- **Stages to Skip**: none
- **Depth**: Standard
- **Test Strategy**: Standard
## Stage Progress
### CONSTRUCTION PHASE
${UNIT_STAGES.map((stage, index) => `- [${index === 0 ? "-" : " "}] ${stage} ${SEPARATOR} EXECUTE`).join("\n")}
- [ ] build-and-test ${SEPARATOR} EXECUTE
## Current Status
- **Lifecycle Phase**: CONSTRUCTION
- **Current Stage**: functional-design
- **Status**: Running
`);
  seedBoltDag(project, ["alpha", "beta"]);
  putAll(project, { "src/alpha.ts": "export const alpha = 1;\n", "src/beta.ts": "export const beta = 1;\n" });
  BEFORE.audit.appendAuditEntry("WORKFLOW_STARTED", { Scope: "classic" }, project);
  return project;
}

/** A Unit's outputs, its claim on `claims`, its reviews where the scope has them, and its completions; returns what was said. */
function buildUnit(release: Release, project: string, unit: string, claims: readonly string[], reviewed: boolean): string {
  let said = "";
  for (const slug of UNIT_STAGES) {
    const stage = release.lib.findStageBySlug(slug);
    if (!stage) throw new Error(`no stage ${slug}`);
    const output = join(seededRecordDir(project), "construction", unit, slug);
    for (const name of stage.produces ?? []) put(output, release.lib.artifactFilename(name), `# ${unit} ${name}\n`);
    if (stage.workspace_requires) {
      put(output, "source-manifest.json", JSON.stringify({ stage: slug, unit, version: 1, writes: claims.map((path) => ({ path })) }));
    }
    if (reviewed) {
      const args = ["review", "--stage", slug, "--reviewer", stage.reviewer as string, "--unit", unit, "--iteration", "1"];
      const asked = unitTool(release, project, "log", args, { ...process.env, AIDLC_DISABLE_SENSORS: "1" });
      said += asked;
      const request = JSON.parse(asked.trim().split(/\r?\n/).at(-1) as string) as { reviewFile: string };
      put(project, request.reviewFile, `**Verdict:** READY\n**Reviewer:** ${stage.reviewer}\n**Iteration:** 1\n\n### Findings\n\nNo blocking findings.\n`);
      unitTool(release, project, "log", [...args, "--verdict", "READY"]);
    }
    release.audit.appendAuditEntry("UNIT_COMPLETED", {
      Stage: slug, Unit: unit,
      "Run floor": release.lib.latestMainWorkflowStageRunFloorForProject(project, slug, true, unit),
      ...(reviewed ? {} : {
        Mode: "wave",
        "Artifact Fingerprint": release.lib.reviewArtifactFingerprint(project, stage, unit, { requireRequiredArtifacts: true }) as string,
      }),
    }, project);
  }
  return said;
}

function recordUnitCheck(release: Release, project: string): void {
  if (readFileSync(seededStateFile(project), "utf-8").includes("- **Construction Verification Command**:")) return;
  const script = join(seededRecordDir(project), "check.cjs");
  writeFileSync(script, "const fs=require('node:fs'); for(const unit of ['alpha','beta']) if(!fs.readFileSync('src/'+unit+'.ts','utf8').includes(unit))process.exit(1);");
  const quote = (value: string): string => process.platform === "win32"
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", "'\\''")}'`;
  const command = `${quote(process.execPath)} ${quote(script)}`;
  const session = "recorded-before-command";
  const identity = ["--stage", STAGE, "--checkpoint", "verification-command", "--command", command, "--session", session];
  const env = { ...process.env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" };
  unitTool(release, project, "log", ["decision", ...identity, "--decision", "Use this command to verify each completed Unit?", "--options", "Approve,Request Changes"], env);
  unitHuman(release, project, "Approve", session);
  unitTool(release, project, "log", ["answer", ...identity, "--details", "Approve"], env);
  unitTool(release, project, "state", ["set-construction-verification-command", command], env);
}

interface UnitCheckpoint { verified?: boolean; approved?: boolean; errors?: string[]; change_notices?: string[] }
const unitCheckpoint = (release: Release, project: string, unit: string, ...args: string[]): UnitCheckpoint =>
  JSON.parse(unitTool(release, project, "bolt", ["checkpoint", "--unit", unit, "--kind", "unit", "--action", ...args])) as UnitCheckpoint;

/** The Unit checked, asked about and approved (by `answered`); returns the lines said about an earlier one. */
function approveUnit(release: Release, project: string, unit: string, answered = release): string[] {
  recordUnitCheck(release, project);
  const verified = unitCheckpoint(release, project, unit, "verify");
  expect(verified.errors).toEqual([]);
  expect(verified.verified).toBe(true);
  const session = `recorded-before-${unit}`;
  unitCheckpoint(release, project, unit, "ask", "--session", session);
  unitHuman(answered, project, "Approve", session);
  expect(unitCheckpoint(answered, project, unit, "approve", "--session", session, "--user-input", "Approve").approved).toBe(true);
  return verified.change_notices ?? [];
}
function nextUnitStep(project: string, observer: NodeJS.ProcessEnv = {}): unknown {
  const said = runOrchestrateNext(join(NOW.src, "tools", "aidlc-orchestrate.ts"), project, [], { env: { ...process.env, ...observer } });
  expect(said.directive, said.stderr).not.toBeNull();
  return said.directive;
}

describe("a Unit approved before the update over a whole folder with a tool's folder in it", () => {
  test.each(POLICIES)("reviewed, Guard Policy %s: it stays approved, and the work goes on to the next Unit", (policy) => {
    const project = twoUnits(policy, "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra") });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    expect(unitCheckpoint(NOW, project, "alpha", "status").approved).toBe(true);
    buildUnit(NOW, project, "beta", ["src/beta.ts"], true);
    expect(approveUnit(NOW, project, "beta")).toEqual([]);
    expect(unitCheckpoint(NOW, project, "alpha", "status").approved).toBe(true);
  });

  // The Stop hook's look and the route check read the step the engine would hand out, and may change no file.
  test.each(["AIDLC_STOP_HOOK_PROBE", "AIDLC_ROUTE_CHECK"])("reviewed, strict, %s: it reads the next Unit's step and writes nothing", (observer) => {
    const files = (project: string): string[] => readdirSync(project, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort()
      .map((path) => `${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
    const project = twoUnits("strict", "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra") });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    const before = files(project);
    expect(nextUnitStep(project, { [observer]: "1" })).toMatchObject({ stage: "functional-design", unit: "beta" });
    expect(files(project)).toEqual(before);
  });

  test("reviewed, strict, NuGet's packages/ in it: it stays approved, and the work goes on to the next Unit", () => {
    const project = twoUnits("strict", "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", ...nugetFolders("infra") });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
  });
  // NuGet's packages/ goes by the rule of .NET's outputs below: where no listing of the whole project was kept, today's registry is asked.
  test.each((["reviewed", "not reviewed"] as const).flatMap((how) => POLICIES.map((policy) => [how, policy] as const)))(
    "%s, Guard Policy %s, NuGet's packages/ and no whole listing kept: it stays approved and nothing is said; a file the team registers there and deletes is named", (how, policy) => {
      const reviewed = how === "reviewed";
      const ours = "infra/legacy/packages/ours/readme.txt";
      const approvedBefore = (): string => {
        const project = twoUnits(policy, reviewed ? "advisory" : "none");
        putAll(project, { "infra/main.txt": "the person's\n", ...nugetFolders("infra"), [ours]: "written by the team\n" });
        buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], reviewed);
        expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
        const kept = join(seededRecordDir(project), ".aidlc-engine", "source-review", STAGE);
        if (reviewed) for (const file of readdirSync(kept).filter((name) => !name.startsWith("unit-"))) rmSync(join(kept, file));
        return project;
      };
      // Said once, at the next step that records changes: beta's own review request, or its check where there is none.
      const saidWithBeta = (project: string): string =>
        `${buildUnit(NOW, project, "beta", ["src/beta.ts"], reviewed)}${approveUnit(NOW, project, "beta").join("\n")}`;
      const project = approvedBefore();
      expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
      expect(saidWithBeta(project)).not.toContain("changed after");

      const deleted = approvedBefore();
      put(deleted, REGISTRY, registering(ours));
      rmSync(join(deleted, ours));
      if (policy === "strict") {
        expect(nextUnitStep(deleted)).toMatchObject({ construction_checkpoint: { unit: "alpha" } });
        return;
      }
      expect(nextUnitStep(deleted)).toMatchObject({ stage: "functional-design", unit: "beta" });
      expect(saidWithBeta(deleted)).toContain(`${ours} changed after ${reviewed ? "the alpha Unit was reviewed" : "you approved Unit alpha"}; carrying on.`);
    });


  // A Unit's own files do not show the registry at the root: the review's row names the whole listing of its moment.
  test("reviewed, strict, a registry at the root: it stays approved, and is asked about once the registry changed", () => {
    const project = twoUnits("strict", "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra"), [REGISTRY]: `${JSON.stringify({ version: 1, exclude: ["scratch"] })}\n` });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    put(project, REGISTRY, `${JSON.stringify({ version: 1, exclude: ["scratch", "infra/old"] })}\n`);
    expect(nextUnitStep(project)).toMatchObject({ construction_checkpoint: { unit: "alpha" } });
  });

  // A release before 2.11.1 kept no listing of the whole project with a Unit's review, and .NET's outputs left in 2.11.0:
  // every such Unit with them in its own listing is one whose registry then cannot be told, so today's is asked.
  test.each(POLICIES)("reviewed with no whole listing kept, Guard Policy %s: .NET's output, built again, leaves it approved; a file the team registers there and deletes is named", (policy) => {
    const project = twoUnits(policy, "advisory");
    const ours = `infra/${DOTNET[0].dir}/ours.txt`;
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra", DOTNET), [ours]: "written by the team\n" });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    const kept = join(seededRecordDir(project), ".aidlc-engine", "source-review", STAGE);
    const whole = readdirSync(kept).filter((file) => !file.startsWith("unit-"));
    expect(whole).not.toEqual([]);
    for (const file of whole) rmSync(join(kept, file));
    toolsRan(project, "infra", DOTNET);
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });

    put(project, REGISTRY, registering(ours));
    rmSync(join(project, ours));
    if (policy === "strict") {
      expect(nextUnitStep(project)).toMatchObject({ construction_checkpoint: { unit: "alpha", rereview: { reviewer: REVIEWER } } });
      return;
    }
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    expect(buildUnit(NOW, project, "beta", ["src/beta.ts"], true)).toContain(`${ours} changed after the alpha Unit was reviewed; carrying on.`);
  });

  // This change decides it so: the team itself took the file out of the source, so what became of it since is not asked about.
  // Without the change the Unit was sent back, also where nobody touched the file.
  test.each(["off", "strict"] as const)("reviewed, Guard Policy %s: a file in .NET's output the team took out of the registry since, edited or deleted: it stays approved and nothing is said", (policy) => {
    const project = twoUnits(policy, "advisory");
    const ours = `infra/${DOTNET[0].dir}/ours.txt`;
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra", DOTNET), [ours]: "written by the team\n", [REGISTRY]: registering(ours, "infra/kept.txt") });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    put(project, REGISTRY, registering("infra/kept.txt"));
    put(project, ours, "edited by the team\n");
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    rmSync(join(project, ours));
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    expect(buildUnit(NOW, project, "beta", ["src/beta.ts"], true)).not.toContain("changed after");
  });

  test("reviewed, strict: the person changed a file beside the folder, so the Unit is asked about", () => {
    const project = twoUnits("strict", "advisory");
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra") });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], true);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    put(project, "infra/main.txt", "changed by the person\n");
    expect(nextUnitStep(project)).toMatchObject({ construction_checkpoint: { unit: "alpha" } });
  });

  test.each(["reviewed", "not reviewed"] as const)("%s, off: a file the person changed beside the folder is named alone", (reviewed) => {
    const project = twoUnits("off", reviewed === "reviewed" ? "advisory" : "none");
    putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra", NAMES) });
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], reviewed === "reviewed");
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    put(project, "infra/main.txt", "changed by the person\n");
    // Said once, at the next step that records changes: beta's own review request, or its check where there is none.
    const said = `${buildUnit(NOW, project, "beta", ["src/beta.ts"], reviewed === "reviewed")}${approveUnit(NOW, project, "beta").join("\n")}`;
    expect(said).toContain("infra/main.txt changed after ");
    expect(said).not.toContain("made.txt");
  });

  test.each([["reviewed", "off"], ["reviewed", "strict"], ["not reviewed", "off"], ["not reviewed", "strict"]] as const)(
    "%s, Guard Policy %s: a question on the screen about it takes its answer after the update", (reviewed, policy) => {
      const project = twoUnits(policy, reviewed === "reviewed" ? "advisory" : "none");
      putAll(project, { "infra/main.txt": "the person's\n", ...toolFolders("infra", reviewed === "reviewed" ? FOLDERS : NAMES) });
      buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], reviewed === "reviewed");
      expect(approveUnit(BEFORE, project, "alpha", NOW)).toEqual([]);
      expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    });

  // An approval without a review keeps the list of its files up to 50 of them.
  const claiming = (policy: Policy, files: number, folder: Folder): string => {
    const project = twoUnits(policy, "none");
    const tools = toolFolders("infra", [folder]);
    putAll(project, tools);
    for (let index = Object.keys(tools).length + 1; index < files; index++) put(project, `infra/part${index}.txt`, "the person's\n");
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], false);
    expect(approveUnit(BEFORE, project, "alpha")).toEqual([]);
    return project;
  };
  const name = NAMES.at(-1) as Folder;
  const row = ROWS.at(-1) as Folder;

  test.each(POLICIES)("without a review, 50 files, Guard Policy %s: it stays approved and nothing is said", (policy) => {
    const project = claiming(policy, 50, name);
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    expect(unitCheckpoint(NOW, project, "alpha", "status").approved).toBe(true);
    buildUnit(NOW, project, "beta", ["src/beta.ts"], false);
    expect(approveUnit(NOW, project, "beta")).toEqual([]);
  });

  // What left cannot be told: past 50 files none are kept, and for a folder that is a tool's only beside its
  // manifest no listing of that moment shows the registry then.
  test.each([
    ["51 files", 51, name, "Unit alpha's files changed after you approved it; carrying on."],
    [`${row.dir}/ beside ${row.manifest}`, 5, row, `infra/${row.dir}/made.txt changed after you approved Unit alpha; carrying on.`],
  ] as const)("without a review, %s: one line, and under strict its check again", (_what, files, folder, line) => {
    const off = claiming("off", files, folder);
    expect(nextUnitStep(off)).toMatchObject({ stage: "functional-design", unit: "beta" });
    buildUnit(NOW, off, "beta", ["src/beta.ts"], false);
    expect(approveUnit(NOW, off, "beta")).toEqual([line]);

    const strict = claiming("strict", files, folder);
    expect(nextUnitStep(strict)).toMatchObject({ construction_checkpoint: { unit: "alpha" } });
    expect(unitCheckpoint(NOW, strict, "alpha", "status").approved).toBe(false);
  });

  test.each(POLICIES.map((policy, index) => [policy, DOTNET[index % DOTNET.length]] as const))("without a review, .NET's output, Guard Policy %s: it stays approved and nothing is said; a file the team registered there and deleted is named", (policy, output) => {
    const project = claiming(policy, 5, output);
    expect(nextUnitStep(project)).toMatchObject({ stage: "functional-design", unit: "beta" });
    buildUnit(NOW, project, "beta", ["src/beta.ts"], false);
    expect(approveUnit(NOW, project, "beta")).toEqual([]);

    const ours = `infra/${output.dir}/made.txt`;
    const deleted = claiming(policy, 5, output);
    put(deleted, REGISTRY, registering(ours));
    rmSync(join(deleted, ours));
    if (policy === "strict") {
      expect(nextUnitStep(deleted)).toMatchObject({ construction_checkpoint: { unit: "alpha" } });
      return;
    }
    expect(nextUnitStep(deleted)).toMatchObject({ stage: "functional-design", unit: "beta" });
    buildUnit(NOW, deleted, "beta", ["src/beta.ts"], false);
    expect(approveUnit(NOW, deleted, "beta")).toEqual([`${ours} changed after you approved Unit alpha; carrying on.`]);
  });
});

// ---- Units built side by side ----------------------------------------------

describe("a batch side by side, its Unit's claim a folder with tools' folders the team committed", () => {
  /** The Unit built in its worktree, checked and reviewed there. */
  function reviewedInWorktree(policy: "off" | "strict", folders: readonly Folder[] = FOLDERS, more: Readonly<Record<string, string>> = {}): string {
    const { fixtureWithSource, prepare, reviewRevisedSource, swarm, writeUnitSource } = BEFORE.swarm;
    const project = fixtureWithSource((code) => putAll(code, { "infra/main.txt": "the person's\n", ...toolFolders("infra", folders), ...more }), ["alpha"], policy);
    accepted(prepare(project));
    writeUnitSource(project, "alpha", 2);
    accepted(swarm(project, ["check", "alpha"]));
    reviewRevisedSource(project, "alpha", ["src/alpha.ts", "infra/"]);
    return project;
  }
  const accepted = (said: { code: number | null; out: string; err: string }): string => {
    expect(said.code, `${said.out}\n${said.err}`).toBe(0);
    return said.out;
  };
  const finalize = (release: Release, project: string): string =>
    accepted(release.swarm.swarm(project, ["finalize", "--batch", "1", "--units", "alpha", "--claimed", "alpha"]));
  const land = (release: Release, project: string): string =>
    accepted(release.swarm.runCheckpointTool(project, "tools/aidlc-worktree.ts", [
      "merge", "--slug", lib.boltSlugForUnit("alpha"), "--target", "main", "--strategy", "squash", "--project-dir", project,
    ]));
  const batch = (project: string): { ready: boolean; approved: boolean; errors: string[]; notices?: string[] } =>
    JSON.parse(accepted(NOW.swarm.runCheckpointTool(project, "tools/aidlc-bolt.ts", [
      "swarm-checkpoint", "--action", "status", "--batch", "1", "--units", "alpha", "--project-dir", project,
    ])));

  test.each(["off", "strict"] as const)("Guard Policy %s: approved before the update, it stays approved", (policy) => {
    const project = reviewedInWorktree(policy);
    finalize(BEFORE, project);
    land(BEFORE, project);
    BEFORE.swarm.approveNativeCheckpoint(project, ["alpha"]);
    expect(batch(project)).toMatchObject({ approved: true, errors: [] });
    const step = NOW.swarm.nextDirective(project);
    expect(step.swarm_checkpoint, JSON.stringify(step)).toBeUndefined();
  });

  // As on a teammate's clone, or here once git pruned it: the listing the review committed stands in for its commit.
  // Beside a manifest a folder is a tool's only with the registry then, which no listing here shows; .NET's outputs and NuGet's packages/ go by today's.
  test.each([["by its name", NAMES, true], ["beside its manifest", ROWS, false], ["beside a .NET project", DOTNET, true]] as const)("strict, the reviewed commit gone, a folder left out %s: approved %p", (_how, folders, stays) => {
    const project = reviewedInWorktree("strict", folders);
    finalize(BEFORE, project);
    land(BEFORE, project);
    BEFORE.swarm.approveNativeCheckpoint(project, ["alpha"]);
    git(project, "gc", "--prune=now", "-q");
    expect(batch(project).approved).toBe(stays);
  });

  test.each(["there", "gone"] as const)("strict, NuGet's packages/ in it, the reviewed commit %s: approved before the update, it stays approved", (commit) => {
    const project = reviewedInWorktree("strict", [], nugetFolders("infra"));
    finalize(BEFORE, project);
    land(BEFORE, project);
    BEFORE.swarm.approveNativeCheckpoint(project, ["alpha"]);
    if (commit === "gone") git(project, "gc", "--prune=now", "-q");
    expect(batch(project)).toMatchObject({ approved: true, errors: [] });
  });

  test("strict, the reviewed commit gone, a file the team registered in .NET's output and deleted: not approved", () => {
    const ours = `infra/${DOTNET[0].dir}/ours.txt`;
    const project = reviewedInWorktree("strict", DOTNET, { [ours]: "written by the team\n", [REGISTRY]: registering(ours) });
    finalize(BEFORE, project);
    land(BEFORE, project);
    BEFORE.swarm.approveNativeCheckpoint(project, ["alpha"]);
    git(project, "gc", "--prune=now", "-q");
    expect(batch(project).approved).toBe(true);
    rmSync(join(project, ours));
    expect(batch(project).approved).toBe(false);
  });

  // Its check compares the review's listing with the reviewed commit's own, so the registry it asks is that commit's.
  test("strict, .NET's output, a registry at the root: approved before the update, it stays approved, also with another registry on disk since", () => {
    const registry = (...exclude: string[]): string => `${JSON.stringify({ version: 1, exclude })}\n`;
    const project = reviewedInWorktree("strict", DOTNET, { [REGISTRY]: registry("scratch") });
    finalize(BEFORE, project);
    land(BEFORE, project);
    BEFORE.swarm.approveNativeCheckpoint(project, ["alpha"]);
    expect(batch(project)).toMatchObject({ approved: true, errors: [] });
    put(project, REGISTRY, registry("scratch", "infra/old"));
    expect(batch(project)).toMatchObject({ approved: true, errors: [] });
  });

  test.each(["off", "strict"] as const)("Guard Policy %s: landed before the update, it is asked about and approved after it", (policy) => {
    const project = reviewedInWorktree(policy);
    finalize(BEFORE, project);
    land(BEFORE, project);
    expect(batch(project)).toMatchObject({ ready: true, errors: [] });
    expect(batch(project).notices ?? []).toEqual([]);
    NOW.swarm.approveNativeCheckpoint(project, ["alpha"]);
  });

  // The Units after a walking skeleton are built from it, so its files are no change of the person's at their first landing.
  test.each([["reviewed", FOLDERS], ["not reviewed", NAMES]] as const)("strict, a walking skeleton approved before the update, %s: the next Unit is built and landed after it", (reviewed, folders) => {
    const { fixtureWithSource, humanChoice, runCheckpointTool } = BEFORE.swarm;
    const project = fixtureWithSource((code) => putAll(code, { "infra/main.txt": "the person's\n", ...toolFolders("infra", folders) }), ["alpha"], "strict");
    seedBoltDagBatches(project, [["alpha"], ["later"]]);
    const state = lib.setField(readFileSync(seededStateFile(project), "utf-8"), "Skeleton Stance", "on");
    writeFileSync(seededStateFile(project), reviewed === "reviewed" ? state : lib.setField(state, "Review Override", "none"));
    put(project, "src/alpha.ts", "export const alpha = 2;\n");
    buildUnit(BEFORE, project, "alpha", ["src/alpha.ts", "infra/"], reviewed === "reviewed");
    git(project, "add", "-A");
    git(project, "commit", "-qm", "walking skeleton");
    const checkpoint = (...args: string[]): string => accepted(runCheckpointTool(project, "tools/aidlc-bolt.ts",
      ["checkpoint", "--unit", "alpha", "--kind", "skeleton", "--session", "skeleton", "--project-dir", project, "--action", ...args]));
    expect(JSON.parse(checkpoint("verify"))).toMatchObject({ verified: true, errors: [] });
    checkpoint("ask");
    humanChoice(project, "Approve", "skeleton");
    checkpoint("approve", "--user-input", "Approve");

    const now = NOW.swarm;
    expect(now.nextDirective(project)).toMatchObject({ kind: "invoke-swarm", units: ["later"], batch: 2 });
    now.publish(project, ["later"]);
    now.approvePlan(project, "later");
    git(project, "add", "-A");
    git(project, "commit", "-qm", "plan for later");
    accepted(now.swarm(project, ["prepare", "--batch", "2", "--units", "later", "--base", "main"]));
    now.writeUnitSource(project, "later", 2);
    accepted(now.swarm(project, ["check", "later"]));
    now.reviewRevisedSource(project, "later");
    accepted(now.swarm(project, ["finalize", "--batch", "2", "--units", "later", "--claimed", "later"]));
    const landed = now.runCheckpointTool(project, "tools/aidlc-worktree.ts", [
      "merge", "--slug", lib.boltSlugForUnit("later"), "--target", "main", "--strategy", "squash", "--project-dir", project,
    ]);
    accepted(landed);
    expect(landed.err).not.toContain("You changed");
  });

  test.each(["off", "strict"] as const)("Guard Policy %s: in its worktree at the update, it is finished and landed after it", (policy) => {
    const project = reviewedInWorktree(policy);
    const said = finalize(NOW, project);
    expect(said).not.toContain("change_notices");
    expect(said).not.toContain("infra/");
    land(NOW, project);
    expect(batch(project)).toMatchObject({ ready: true, errors: [] });
  });
});
