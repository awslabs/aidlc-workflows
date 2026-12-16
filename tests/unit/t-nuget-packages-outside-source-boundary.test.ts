// covers: function:workspaceSourceState, function:codekbSourceSize, function:codekbSourceFingerprint, function:shapeSourceSnapshotIndex, function:recordedSourceListingUnderCurrentBoundary, function:nugetOwnsPackages, function:nugetPackagesFolders, function:withoutNugetPackageFiles
//
// NuGet's packages.config restore fills `packages/` beside the solution, and a
// repo-local global packages folder sits at `.nuget/packages`. The source-boundary
// walk read and hashed every file in both, so on a large .NET monorepo one
// git-ignored `packages/` of DLLs was most of the bytes read on every routing
// call, and a package restore changed the fingerprint (#4466). It is the NuGet
// form of Composer's `vendor/` (#1879): `packages/` is outside the boundary
// beside a `packages.config` and inside a `.nuget/` directory, unless a path
// under it is registered. Beside a `.sln`/`.slnx` it is outside only in the
// shape restore writes (`packages/<Id>.<Version>/<Id>.<Version>.nupkg`): JS
// monorepos and .NET repos keep real source under `packages/` beside a root
// solution. A `nuget.config` only names feeds, so it marks nothing. Evidence
// recorded before the change drops the package files it listed, so a changed-
// files line names only real changes.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  codekbSourceFingerprint,
  codekbSourceSize,
  recordedSourceListingUnderCurrentBoundary,
  shapeSourceSnapshotIndex,
  workspaceSourceState,
} from "../../core/tools/aidlc-lib.ts";
import { nugetOwnsPackages, nugetPackagesFolders } from "../../core/tools/aidlc-nuget-packages.ts";

const created: string[] = [];
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true });
});

function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-nuget-"));
  created.push(dir);
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  return dir;
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function fingerprint(dir: string): string {
  const state = workspaceSourceState(dir);
  expect(state).not.toBeNull();
  return state!.fingerprint;
}

// The issue's reproduction: a solution at the root, a project with its
// packages.config below it, and the restored packages/ beside the solution.
const SOLUTION = {
  "App.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
  "src/App/App.csproj": "<Project />\n",
  "src/App/packages.config": '<packages><package id="Foo" version="1.0.0" /></packages>\n',
  "src/App/Program.cs": "class Program { static void Main() {} }\n",
};
const DLL = "MZ\0\0binary";
const NUPKG = "PK\u0003\u0004zip";

describe("t-nuget-packages-outside-source-boundary", () => {
  test("a restored packages/ beside the solution leaves the fingerprint unchanged; source still binds", () => {
    const dir = workspace(SOLUTION);
    const before = fingerprint(dir);
    write(dir, "packages/Foo.1.0.0/Foo.1.0.0.nupkg", NUPKG);
    write(dir, "packages/Foo.1.0.0/lib/net48/Foo.dll", DLL);
    expect(fingerprint(dir)).toBe(before);
    write(dir, "packages/Foo.1.0.0/lib/net48/Foo.dll", `${DLL}2`);
    expect(fingerprint(dir)).toBe(before);
    write(dir, "src/App/Program.cs", "class Program { static void Main() { } }\n");
    expect(fingerprint(dir)).not.toBe(before);
  });

  test.each([
    ["App.sln"],
    ["App.slnx"],
    ["App.SLN"],
    ["packages.config"],
    ["Packages.Config"],
  ])("a restored packages/ beside %s is outside, at the root and in a nested folder", (manifest) => {
    const dir = workspace({ "src/Lib/Lib.cs": "class Lib {}\n", [manifest]: "<x />\n", [`src/Lib/${manifest}`]: "<x />\n" });
    const before = fingerprint(dir);
    write(dir, "packages/Foo.1.0.0/Foo.1.0.0.nupkg", NUPKG);
    write(dir, "packages/Foo.1.0.0/lib/Foo.dll", DLL);
    write(dir, "src/Lib/packages/Bar.2.0.0/Bar.2.0.0.NUPKG", NUPKG);
    write(dir, "src/Lib/packages/Bar.2.0.0/lib/Bar.dll", DLL);
    expect(fingerprint(dir)).toBe(before);
  });

  test("a JS workspace's packages/ beside a root solution stays bound, for the walk, CodeKB and the swarm snapshot", () => {
    const dir = workspace({
      "App.sln": "Microsoft Visual Studio Solution File\n",
      "package.json": '{"name":"root","workspaces":["packages/*"]}\n',
      "packages/web/package.json": '{"name":"web"}\n',
      "packages/web/src/index.ts": "export const a = 1;\n",
    });
    expect(nugetOwnsPackages(["App.sln", "package.json", "packages"], dir)).toBe(false);
    const before = fingerprint(dir);
    const token = codekbSourceFingerprint(dir, ["./"]);
    write(dir, "packages/web/src/index.ts", "export const a = 2;\n");
    expect(fingerprint(dir)).not.toBe(before);
    expect(codekbSourceFingerprint(dir, ["./"])).not.toBe(token);
    // A built DLL in a JS package is no .nupkg: the folder is still source.
    write(dir, "packages/web/assets/web.dll", DLL);
    const built = fingerprint(dir);
    write(dir, "packages/web/assets/web.dll", `${DLL}2`);
    expect(fingerprint(dir)).not.toBe(built);
    rmSync(join(dir, "packages/web/assets"), { recursive: true });

    const git = (args: string[], env?: NodeJS.ProcessEnv) => {
      const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8", env: env ?? process.env });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    git(["init", "-q"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "t"]);
    // App.sln, package.json and the web package's two files.
    expect(codekbSourceSize(dir)).toEqual({ files: 4, lines: 4 });
    // A NuGet solution in its own folder: its restored packages/ is HEAD's in the snapshot.
    write(dir, "dotnet/Svc.sln", "Microsoft Visual Studio Solution File\n");
    write(dir, "dotnet/packages/Foo.1.0.0/Foo.1.0.0.nupkg", NUPKG);
    write(dir, "dotnet/packages/Foo.1.0.0/lib/Foo.dll", DLL);
    git(["add", "-A"]);
    git(["commit", "-qm", "base"]);
    const committedDll = git(["rev-parse", "HEAD:dotnet/packages/Foo.1.0.0/lib/Foo.dll"]).trim();
    write(dir, "dotnet/packages/Foo.1.0.0/lib/Foo.dll", `${DLL}restored`);
    write(dir, "packages/web/src/index.ts", "export const a = 3;\n");
    const indexFile = join(tmpdir(), `t-nuget-packages-index-${process.pid}-${Date.now()}`);
    created.push(indexFile);
    const env = { ...process.env, GIT_INDEX_FILE: indexFile };
    git(["read-tree", "HEAD"], env);
    git(["add", "-A"], env);
    expect(shapeSourceSnapshotIndex(dir, indexFile, false)).not.toBeNull();
    const staged = new Map(
      git(["ls-files", "-s"], env)
        .trim()
        .split("\n")
        .map((line) => [line.slice(line.indexOf("\t") + 1), line.split(" ")[1]]),
    );
    expect(staged.get("dotnet/packages/Foo.1.0.0/lib/Foo.dll")).toBe(committedDll);
    expect(staged.get("packages/web/src/index.ts")).toBe(git(["hash-object", "packages/web/src/index.ts"]).trim());
  });

  test("a repo-local .nuget/packages is outside, with no manifest anywhere; the rest of .nuget/ stays bound", () => {
    const dir = workspace({ "src/Lib.cs": "class Lib {}\n", ".nuget/NuGet.targets": "<Project />\n" });
    const before = fingerprint(dir);
    write(dir, ".nuget/packages/foo/1.0.0/lib/net8.0/foo.dll", DLL);
    write(dir, "tools/.nuget/packages/bar/2.0.0/bar.nupkg", DLL);
    expect(fingerprint(dir)).toBe(before);
    write(dir, ".nuget/NuGet.targets", "<Project><!-- edited --></Project>\n");
    expect(fingerprint(dir)).not.toBe(before);
  });

  test("a JS monorepo's packages/ with no NuGet manifest beside it stays bound, even beside a nuget.config", () => {
    const dir = workspace({
      "package.json": '{"name":"root","workspaces":["packages/*"]}\n',
      "web.config": "<configuration />\n",
      "nuget.config": "<configuration><packageSources /></configuration>\n",
      "packages/app/src/index.ts": "export const a = 1;\n",
    });
    const before = fingerprint(dir);
    write(dir, "packages/app/src/index.ts", "export const a = 2;\n");
    const edited = fingerprint(dir);
    expect(edited).not.toBe(before);
    write(dir, "packages/lib/package.json", '{"name":"lib"}\n');
    expect(fingerprint(dir)).not.toBe(edited);
  });

  test("packages/ below a solution's folder, not beside the solution, stays bound", () => {
    const dir = workspace({ ...SOLUTION, "web/packages/ui/index.ts": "export const ui = 1;\n" });
    const before = fingerprint(dir);
    write(dir, "web/packages/ui/index.ts", "export const ui = 2;\n");
    expect(fingerprint(dir)).not.toBe(before);
  });

  test("a path registered in .aidlc-source-paths.json under packages/ is bound again", () => {
    const dir = workspace({
      ...SOLUTION,
      ".aidlc-source-paths.json": JSON.stringify({ version: 1, paths: ["packages/Local.1.0.0/src"] }),
    });
    write(dir, "packages/Local.1.0.0/src/Local.cs", "class Local {}\n");
    write(dir, "packages/Foo.1.0.0/Foo.1.0.0.nupkg", NUPKG);
    write(dir, "packages/Foo.1.0.0/lib/Foo.dll", DLL);
    const before = fingerprint(dir);
    write(dir, "packages/Foo.1.0.0/lib/Foo.dll", `${DLL}2`);
    expect(fingerprint(dir)).toBe(before);
    write(dir, "packages/Local.1.0.0/src/Local.cs", "class Local { }\n");
    expect(fingerprint(dir)).not.toBe(before);
  });

  // Computed on main before this change: a workspace with no NuGet manifest and
  // no .nuget/ folder keeps its fingerprint, so its recorded evidence still matches.
  test("a workspace without NuGet folders keeps the fingerprint main gave it", () => {
    const dir = workspace({
      "package.json": '{"name":"root","workspaces":["packages/*"]}\n',
      "packages/app/src/index.ts": "export const a = 1;\n",
      "php/composer.json": '{"name":"app/php"}\n',
      "php/vendor/acme/a.php": "<?php\n",
      "dotnet/App.csproj": "<Project />\n",
      "dotnet/bin/App.dll": DLL,
      "web.config": "<configuration />\n",
    });
    expect(fingerprint(dir)).toBe(PINNED_NO_NUGET_FINGERPRINT);
  });

  test("CodeKB's size count and non-git token leave NuGet packages out too", () => {
    const dir = workspace({ ...SOLUTION, ".nuget/NuGet.targets": "<Project />\n" });
    const token = codekbSourceFingerprint(dir, ["./"]);
    write(dir, "packages/Foo.1.0.0/Foo.1.0.0.nupkg", "restored\n");
    write(dir, "packages/Foo.1.0.0/content/readme.txt", "restored\n");
    write(dir, "src/App/packages/Bar.1.0.0/content/readme.txt", "restored\n");
    write(dir, ".nuget/packages/bar/1.0.0/readme.txt", "restored\n");
    expect(codekbSourceFingerprint(dir, ["./"])).toBe(token);
    write(dir, "src/App/Program.cs", "class Program { }\n");
    expect(codekbSourceFingerprint(dir, ["./"])).not.toBe(token);
    const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf-8" });
    expect(git("init", "-q").status).toBe(0);
    // App.sln, App.csproj, packages.config, Program.cs and NuGet.targets.
    expect(codekbSourceSize(dir)).toEqual({ files: 5, lines: 5 });
  });

  // Evidence recorded before the upgrade listed every package file. Read under
  // today's walk it drops them, as it drops .NET outputs, so a changed-files
  // line names only what really changed.
  test("a recorded listing drops NuGet package files and keeps a JS packages/ beside a solution", () => {
    const file = (n: string) => `100644 ${n.repeat(64)}`;
    const recorded = new Map<string, string>([
      ["\u0000App.sln", file("a")],
      ["\u0000packages/Foo.1.0.0/Foo.1.0.0.nupkg", file("b")],
      ["\u0000packages/Foo.1.0.0/lib/net48/Foo.dll", file("c")],
      ["\u0000packages/Local.1.0.0/src/Local.cs", file("d")],
      ["\u0000src/App/packages.config", file("e")],
      ["\u0000src/App/packages/Bar.1.0.0/lib/Bar.dll", file("f")],
      ["\u0000.nuget/packages/baz/1.0.0/baz.dll", file("1")],
      ["\u0000.nuget/NuGet.targets", file("2")],
      ["repo-a\u0000Web.slnx", file("3")],
      ["repo-a\u0000packages/web/src/index.ts", file("4")],
      ["repo-a\u0000packages/web/assets/web.dll", file("5")],
      ["repo-a\u0000lib/packages/x.dll", file("6")],
    ]);
    const current = new Map<string, string>([
      ["\u0000App.sln", file("a")],
      // Registered, so today's walk still carries it.
      ["\u0000packages/Local.1.0.0/src/Local.cs", file("d")],
      ["\u0000src/App/packages.config", file("e")],
      ["\u0000.nuget/NuGet.targets", file("2")],
      ["repo-a\u0000Web.slnx", file("3")],
      ["repo-a\u0000packages/web/src/index.ts", file("7")],
    ]);
    const kept = recordedSourceListingUnderCurrentBoundary(recorded, current);
    expect([...kept.keys()].sort()).toEqual([
      "\u0000.nuget/NuGet.targets",
      "\u0000App.sln",
      "\u0000packages/Local.1.0.0/src/Local.cs",
      "\u0000src/App/packages.config",
      "repo-a\u0000Web.slnx",
      "repo-a\u0000lib/packages/x.dll",
      "repo-a\u0000packages/web/assets/web.dll",
      "repo-a\u0000packages/web/src/index.ts",
    ]);
    const nuget = nugetPackagesFolders(current, recorded);
    expect(["\u0000", "\u0000src/App/", "\u0000.nuget/", "repo-a\u0000", "repo-a\u0000lib/"].map(nuget)).toEqual([
      true, true, true, false, false,
    ]);
  });
});

const PINNED_NO_NUGET_FINGERPRINT = "dcbc53173d7ab949b4fcef410d94049dc8f1d47ef21246c896f6f9bed561ddd3";
