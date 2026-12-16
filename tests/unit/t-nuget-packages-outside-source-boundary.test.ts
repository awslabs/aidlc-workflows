// covers: function:workspaceSourceState, function:codekbSourceSize, function:codekbSourceFingerprint
//
// NuGet's packages.config restore fills `packages/` beside the solution, and a
// repo-local global packages folder sits at `.nuget/packages`. The source-boundary
// walk read and hashed every file in both, so on a large .NET monorepo one
// git-ignored `packages/` of DLLs was most of the bytes read on every routing
// call, and a package restore changed the fingerprint (#4466). It is the NuGet
// form of Composer's `vendor/` (#1879): `packages/` is outside the boundary
// beside a `.sln`/`.slnx` or `packages.config`, and inside a `.nuget/`
// directory, unless a path under it is registered. Elsewhere `packages/` stays
// bound, because JS monorepos keep their real source there; a `nuget.config`
// only names feeds, so it does not mark a `packages/` beside it.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codekbSourceFingerprint, codekbSourceSize, workspaceSourceState } from "../../core/tools/aidlc-lib.ts";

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

describe("t-nuget-packages-outside-source-boundary", () => {
  test("a restored packages/ beside the solution leaves the fingerprint unchanged; source still binds", () => {
    const dir = workspace(SOLUTION);
    const before = fingerprint(dir);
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
  ])("packages/ beside %s is outside, at the root and in a nested folder", (manifest) => {
    const dir = workspace({ "src/Lib/Lib.cs": "class Lib {}\n", [manifest]: "<x />\n", [`src/Lib/${manifest}`]: "<x />\n" });
    const before = fingerprint(dir);
    write(dir, "packages/Foo.1.0.0/Foo.nupkg", DLL);
    write(dir, "src/Lib/packages/Bar.2.0.0/lib/Bar.dll", DLL);
    expect(fingerprint(dir)).toBe(before);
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
});

const PINNED_NO_NUGET_FINGERPRINT = "dcbc53173d7ab949b4fcef410d94049dc8f1d47ef21246c896f6f9bed561ddd3";
