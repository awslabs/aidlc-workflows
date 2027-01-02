// covers: stage:initialization/workspace-detection
//
// t203: nested-project workspace detection + the greenfield advisory for
// incremental scopes + AI-DLC's own files never counting as the project's
// code. Mechanism: none for the detectWorkspace cases (pure in-process over
// hand-built temp trees), cli for the advisory cases (they spawn the real
// intent-create tool to observe its stderr) and for the Cursor install cases
// (they spawn the real config and intent-create tools). Technique:
// known-answer.
//
// THREE fixes are pinned here.
//
//   1. detectWorkspace NESTED-PROJECT FALLBACK (#462, #438). The scanner
//      classified a project Greenfield whenever its source lived below an
//      arbitrarily-named container chain, because every signal was root-relative
//      and the recursion allowlist was a fixed six-name set. When no top-level
//      signal fires, the scanner now walks candidate containers up to three
//      levels below the root (skipping dot-dirs, SCAN_EXCLUDE,
//      NESTED_SCAN_EXCLUDE, SCAN_SOURCE_DIRS, symlinks, and non-dirs), aggregates
//      every hit, and records workspace-relative hit paths in
//      ScanResult.nestedRoot. Once there is a hit, each visited git repository
//      with no hit of its own is named too, so a multi-repo parent folder does
//      not report one repo as the whole project. Root behavior is
//      byte-identical for a normal top-level layout, so the fallback never
//      runs then.
//
//   2. The GREENFIELD ADVISORY (#438). An incremental scope (bugfix/refactor/
//      security-patch) presumes existing code. We do NOT override routing (an
//      empty workspace genuinely has nothing to reverse-engineer, and forcing
//      Brownfield would break the greenfield RE-skip pins). Instead intent-create
//      writes a one-line stderr advisory when such a scope scans Greenfield,
//      pointing the user at saying it is existing code (--project-type
//      brownfield). Routing is unchanged: reverse-engineering still
//      greenfield-SKIPs.
//
//   3. AI-DLC's OWN WHOLE FILES. Cursor's copy runtime ships its installer as
//      a root install.ts, and copying the whole runtime/cursor/ tree leaves it
//      in the project. The root file sweep counted it as TypeScript, so an
//      empty Cursor workspace scanned Brownfield and Reverse Engineering ran
//      over the framework install. The scanner now skips every file an
//      installed harness's projection descriptor lists as a whole-file root
//      integration; a root install.ts that no installed harness claims, such
//      as one beside a native Cursor setup (which writes none), is still the
//      project's code.
//
// detectWorkspace is a pure function of the directory tree, so each detection
// case builds a FRESH mkdtemp dir, writes the signal files inline, and reads the
// classified ScanResult back in-process. The advisory cases spawn the shipped
// intent-create tool against a scaffolded temp project and read its stderr. All
// temp dirs are removed in afterAll. NOTHING is written under tests/fixtures/**.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestProject } from "../harness/fixtures.ts";
import { detectWorkspace, LANG_BY_EXT } from "../../dist/claude/.claude/tools/aidlc-utility.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const REPO_ROOT = join(import.meta.dir, "..", "..");
const UTIL = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-utility.ts");

const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

/** A fresh empty temp dir (no scaffold; detectWorkspace scans the bare tree). */
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "aidlc-t203-"));
  tempDirs.push(d);
  return d;
}

function put(root: string, rel: string[], body: string): void {
  const full = join(root, ...rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, body, "utf-8");
}

const PKG_REACT = JSON.stringify({ name: "x", dependencies: { react: "^18.0.0" } });

describe("t203 nested-project detection (bounded recursive fallback)", () => {
  test("nested wordbook/package.json + src -> Brownfield with nestedRoot", () => {
    const d = tmp();
    put(d, ["wordbook", "package.json"], PKG_REACT);
    put(d, ["wordbook", "src", "app.ts"], "export const app = 1;\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("wordbook");
    // The nested subdir's findings merge into the result. Pinned EXACT so a
    // count inflation (each file seen once and only once) cannot hide.
    expect(scan.languages).toBe("TypeScript");
    expect(scan.frameworks).toContain("React");
  });

  test("nested source-dir files are counted ONCE: 4 top-level .py beat 3 .ts under src/", () => {
    // Regression pin for the depth-1 double count: the container file sweep
    // used to enter <sub>/src at depth 1 AND the SCAN_SOURCE_DIRS recurse
    // counted it again, doubling TypeScript (3 -> 6) past Python (4) and
    // flipping the reported primary language. The same layout at the root
    // already reported Python; nested must agree.
    const d = tmp();
    for (const f of ["a", "b", "c", "e"]) {
      put(d, ["engine", `${f}.py`], "print(1)\n");
    }
    for (const f of ["x", "y", "z"]) {
      put(d, ["engine", "src", `${f}.ts`], "export const v = 1;\n");
    }
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("engine");
    // Python (4) primary, TypeScript (3) secondary (>= 20% threshold). The
    // doubled count would report "TypeScript, Python".
    expect(scan.languages).toBe("Python, TypeScript");
  });

  test("deep backend/server/main.go -> Brownfield with nestedRoot", () => {
    const d = tmp();
    put(d, ["backend", "server", "main.go"], "package main\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("backend/server");
    expect(scan.languages).toBe("Go");
  });

  test("manifest-only svc/go.mod -> Brownfield (manifest signal, no source files)", () => {
    const d = tmp();
    put(d, ["svc", "go.mod"], "module x\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("svc");
  });

  test("empty dir -> Greenfield, no nestedRoot", () => {
    const d = tmp();
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
    expect(scan.languages).toBe("Unknown");
  });

  test("top-level project (root src/) unchanged: Brownfield, no nestedRoot (fallback does not fire)", () => {
    const d = tmp();
    put(d, ["src", "app.ts"], "export const app = 1;\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBeUndefined();
    expect(scan.languages).toBe("TypeScript");
  });

  test("odd-case root SRC/main.py remains Brownfield via the fallback", () => {
    const d = tmp();
    put(d, ["SRC", "main.py"], "print(1)\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("SRC");
    expect(scan.languages).toBe("Python");
  });

  test("excluded-dirs-only (docs, examples, demo, fixtures, ...) -> Greenfield (no false positive)", () => {
    const d = tmp();
    for (const dir of [
      "docs",
      "examples",
      "scripts",
      ".github",
      "demo",
      "demos",
      "reference",
      "testdata",
      "fixtures",
      "templates",
    ]) {
      put(d, [dir, "sample.py"], "print(1)\n");
    }
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
  });

  test("two nested repos -> Brownfield, both recorded in nestedRoot (sorted)", () => {
    const d = tmp();
    for (const repo of ["web", "api"]) {
      put(d, [repo, "src", "m.ts"], "export const z = 1;\n");
    }
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("api, web");
  });

  test("a symlinked subdirectory is skipped by the fallback", () => {
    const d = tmp();
    const real = tmp();
    put(real, ["src", "a.ts"], "export const q = 1;\n");
    symlinkSync(real, join(d, "linked"));
    expect(detectWorkspace(d).projectType).toBe("Greenfield");
  });

  test("services/api/src/main.py -> Brownfield at nestedRoot services/api without double counting", () => {
    const d = tmp();
    for (const f of ["main", "a", "b", "c"]) {
      put(d, ["services", "api", "src", `${f}.py`], "print(1)\n");
    }
    for (const f of ["x", "y", "z"]) {
      put(d, ["services", "api", "src", `${f}.ts`], "export const v = 1;\n");
    }
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("services/api");
    expect(scan.languages).toBe("Python, TypeScript");
  });

  test("a project root at the depth-3 cap is Brownfield", () => {
    const d = tmp();
    put(d, ["workspace", "services", "api", "src", "main.py"], "print(1)\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("workspace/services/api");
    expect(scan.languages).toBe("Python");
  });

  test("source strictly beyond the depth-3 container cap stays Greenfield", () => {
    const d = tmp();
    put(d, ["one", "two", "three", "four", "src", "main.py"], "print(1)\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
    expect(scan.languages).toBe("Unknown");
  });

  test("direct source file in a fourth arbitrary container stays Greenfield", () => {
    const d = tmp();
    put(d, ["one", "two", "three", "four", "main.py"], "print(1)\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
    expect(scan.languages).toBe("Unknown");
  });

  test("manifest in a fourth arbitrary container stays Greenfield", () => {
    const d = tmp();
    put(d, ["one", "two", "three", "four", "go.mod"], "module x\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
    expect(scan.buildSystem).toBe("Unknown");
  });

  test("sibling projects aggregate independently without a premature parent hit", () => {
    const d = tmp();
    put(d, ["services", "api", "main.py"], "print(1)\n");
    put(d, ["services", "web", "package.json"], PKG_REACT);
    put(d, ["services", "web", "src", "app.ts"], "export const app = 1;\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("services/api, services/web");
    expect(scan.languages).toBe("Python, TypeScript");
    expect(scan.frameworks).toBe("React");
    expect(scan.buildSystem).toBe("npm (package.json)");
  });

  test("source under an excluded name at depth 2 stays Greenfield", () => {
    const d = tmp();
    put(d, ["foo", "examples", "x.py"], "print(1)\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
    expect(scan.languages).toBe("Unknown");
  });

  // A parent folder (not a repo) holding an api repo with code and a web repo
  // with only index.html. The scan used to name "api" alone, so the web repo
  // looked ignored. A plain folder with no signal is still not a nested root.
  test("a sibling git repo with no counted source is named beside the hit", () => {
    const d = tmp();
    put(d, ["api", ".git", "HEAD"], "ref: refs/heads/main\n");
    put(d, ["api", "package.json"], JSON.stringify({ name: "shop-api" }));
    put(d, ["api", "index.js"], "module.exports = 1;\n");
    put(d, ["web", ".git", "HEAD"], "ref: refs/heads/main\n");
    put(d, ["web", "index.html"], "<!doctype html>\n");
    put(d, ["notes", "todo.txt"], "later\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("api, web");
    expect(scan.languages).toBe("JavaScript");
  });

  test("a signal-less git repo alone adds no nested root and stays Greenfield", () => {
    const d = tmp();
    put(d, ["web", ".git", "HEAD"], "ref: refs/heads/main\n");
    put(d, ["web", "index.html"], "<!doctype html>\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
  });

  test("a git repo with a hit below it is named by that hit only", () => {
    const d = tmp();
    put(d, ["web", ".git", "HEAD"], "ref: refs/heads/main\n");
    put(d, ["web", "site", "src", "app.ts"], "export const app = 1;\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.nestedRoot).toBe("web/site");
  });

  // A live Claude Code run in a folder holding two Terraform roots heard "The
  // scan found no code in this folder yet".
  test("infrastructure code is code: two Terraform roots -> Brownfield, both named", () => {
    const d = tmp();
    for (const root of ["queue", "worker"]) {
      put(d, ["infra", root, "main.tf"], 'resource "aws_sqs_queue" "q" {\n  name = "orders"\n}\n');
      put(d, ["infra", root, "variables.tf"], 'variable "env" {}\n');
      // The provider lock file Terraform writes beside a root is not a language of its own.
      put(d, ["infra", root, ".terraform.lock.hcl"], 'provider "registry.terraform.io/hashicorp/aws" {}\n');
    }
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.languages).toBe("Terraform");
    expect(scan.nestedRoot).toBe("infra/queue, infra/worker");
    const bicep = tmp();
    put(bicep, ["main.bicep"], "param location string\n");
    expect(detectWorkspace(bicep).languages).toBe("Bicep");
    const terragrunt = tmp();
    put(terragrunt, ["live", "prod", "terragrunt.hcl"], "include \"root\" {}\n");
    expect(detectWorkspace(terragrunt).projectType).toBe("Brownfield");
  });

  // A project whose code is scripts (an installer, ops tooling, an admin
  // module) is existing code, named by its language.
  test("scripts are code: shell and PowerShell -> Brownfield, language named", () => {
    const sh = tmp();
    put(sh, ["f2c.sh"], '#!/bin/sh\necho "scale=2; ($1-32)*5/9" | bc\n');
    put(sh, ["test.sh"], '#!/bin/sh\n[ "$(sh f2c.sh 212)" = "100.00" ]\n');
    const shScan = detectWorkspace(sh);
    expect(shScan.projectType).toBe("Brownfield");
    expect(shScan.languages).toBe("Shell");

    const bashAndZsh = tmp();
    put(bashAndZsh, ["install.bash"], "#!/usr/bin/env bash\n");
    put(bashAndZsh, ["prompt.zsh"], "autoload -U colors\n");
    expect(detectWorkspace(bashAndZsh).languages).toBe("Shell");

    const ps = tmp();
    put(ps, ["Admin.ps1"], "Write-Host hi\n");
    put(ps, ["Helpers.psm1"], "function Get-X {}\n");
    const psScan = detectWorkspace(ps);
    expect(psScan.projectType).toBe("Brownfield");
    expect(psScan.languages).toBe("PowerShell");

    const nested = tmp();
    put(nested, ["ops", "deploy", "deploy.sh"], "#!/bin/sh\n");
    const nestedScan = detectWorkspace(nested);
    expect(nestedScan.projectType).toBe("Brownfield");
    expect(nestedScan.nestedRoot).toBe("ops/deploy");
  });

  // CloudFormation, SAM, Kubernetes and Helm share their extensions with plain
  // configuration, so a file counts by what it says.
  test("YAML and JSON infrastructure is code, named by what the files declare", () => {
    const languagesOf = (dir: string) => {
      const scan = detectWorkspace(dir);
      expect(scan.projectType).toBe("Brownfield");
      return scan.languages;
    };

    const cfn = tmp();
    put(cfn, ["templates", "vpc.template.yaml"], "AWSTemplateFormatVersion: 2010-09-09\nResources: {}\n");
    expect(languagesOf(cfn)).toBe("CloudFormation");

    const sam = tmp();
    put(sam, ["template.yaml"], "Transform: AWS::Serverless-2016-10-31\n");
    expect(languagesOf(sam)).toBe("CloudFormation");

    const bare = tmp();
    put(bare, ["stacks", "bucket.yml"], "Resources:\n  Bucket:\n    Type: AWS::S3::Bucket\n");
    expect(languagesOf(bare)).toBe("CloudFormation");

    const json = tmp();
    put(json, ["infrastructure", "queue.json"], '{"Resources": {"Q": {"Type": "AWS::SQS::Queue"}}}\n');
    expect(languagesOf(json)).toBe("CloudFormation");

    const k8s = tmp();
    put(k8s, ["deploy", "app.yaml"], "apiVersion: apps/v1\nkind: Deployment\n");
    expect(languagesOf(k8s)).toBe("Kubernetes");

    const helm = tmp();
    put(helm, ["charts", "web", "Chart.yaml"], "apiVersion: v2\nname: web\n");
    put(helm, ["charts", "web", "templates", "svc.yaml"], "apiVersion: v1\nkind: Service\n");
    expect(languagesOf(helm)).toBe("Kubernetes");
  });

  test("configuration, CI and sample YAML or JSON alone is not code", () => {
    const d = tmp();
    put(d, ["README.md"], "# new\n");
    put(d, [".github", "workflows", "ci.yml"], "on: push\njobs: {}\n");
    put(d, ["mkdocs.yml"], "site_name: Docs\n");
    put(d, ["openapi.yaml"], "openapi: 3.0.0\ninfo:\n  title: x\n");
    put(d, ["locales", "en.yaml"], "en:\n  type: AWS::S3::Bucket\n");
    put(d, ["docker-compose.yml"], "services:\n  db:\n    image: postgres\n");
    put(d, ["package.json"], '{"name": "x", "devDependencies": {"prettier": "3"}}\n');
    put(d, ["tsconfig.json"], '{"compilerOptions": {}}\n');
    put(d, ["catalog-info.yaml"], "apiVersion: backstage.io/v1alpha1\nkind: Component\n");
    put(d, ["examples", "pod.yaml"], "apiVersion: v1\nkind: Pod\n");
    put(d, ["cdk.out", "Stack.template.json"], '{"AWSTemplateFormatVersion": "2010-09-09"}\n');
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.languages).toBe("Unknown");
  });

  test("infrastructure files never push a programming language off the list", () => {
    const d = tmp();
    put(d, ["main.py"], "print(1)\n");
    for (let i = 0; i < 10; i++) {
      put(d, ["deploy", `svc-${i}.yaml`], "apiVersion: v1\nkind: Service\n");
    }
    expect(detectWorkspace(d).languages).toBe("Kubernetes, Python");
  });

  // The walk for infrastructure files is its own, so finding one in a folder
  // does not stop the scan from reaching the code below it.
  test("a manifest beside deeper code keeps that code's language", () => {
    const d = tmp();
    put(d, ["platform", "ns.yaml"], "apiVersion: v1\nkind: Namespace\n");
    put(d, ["platform", "api", "main.go"], "package main\n");
    expect(detectWorkspace(d).languages).toBe("Go, Kubernetes");
  });

  // The stage an agent reads names the file types the scan counts as code;
  // each one added to the scan is added to Step 3 too.
  test("Step 3's source-file list names exactly the file types the scan counts", () => {
    const stage = readFileSync(
      join(REPO_ROOT, "core", "aidlc-common", "stages", "initialization", "workspace-detection.md"),
      "utf-8",
    );
    const bullet = stage.split("\n").find((line) => line.startsWith("- Source code files exist"));
    expect(bullet).toBeDefined();
    const named = new Set(
      [...(bullet ?? "").matchAll(/`([^`]+)`/g)]
        .map((m) => m[1] ?? "")
        .filter((token) => /^\.[a-z0-9]+$/.test(token)),
    );
    const counted = new Set(Object.keys(LANG_BY_EXT));
    expect({
      "counted by the scan, missing from Step 3": [...counted].filter((ext) => !named.has(ext)).sort(),
      "named in Step 3, not counted by the scan": [...named].filter((ext) => !counted.has(ext)).sort(),
    }).toEqual({
      "counted by the scan, missing from Step 3": [],
      "named in Step 3, not counted by the scan": [],
    });
  });

  // Hooks in tool folders are setup for the tools, not the project's code.
  test("a shell hook in a dot-folder alone is not code", () => {
    const d = tmp();
    put(d, [".devcontainer", "post-create.sh"], "#!/bin/sh\nnpm i\n");
    put(d, [".husky", "pre-commit.sh"], "#!/bin/sh\nnpm test\n");
    put(d, ["README.md"], "# new\n");
    expect(detectWorkspace(d).projectType).toBe("Greenfield");
  });

  test("each of these languages alone is existing code, named", () => {
    const cases: [string, string][] = [
      ["main.dart", "Dart"],
      ["Main.scala", "Scala"],
      ["app.ex", "Elixir"],
      ["mix.exs", "Elixir"],
      ["init.lua", "Lua"],
      ["analysis.R", "R"],
      ["helpers.r", "R"],
      ["Bridge.mm", "Objective-C"],
      ["orders.sql", "SQL"],
      ["App.vue", "Vue"],
      ["App.svelte", "Svelte"],
    ];
    for (const [file, language] of cases) {
      const d = tmp();
      put(d, ["models", file], "x\n");
      const scan = detectWorkspace(d);
      expect([file, scan.projectType, scan.languages]).toEqual([file, "Brownfield", language]);
    }
  });

  // MATLAB shares the extension with Objective-C, so neither is claimed.
  test("a .m file alone is not counted", () => {
    const d = tmp();
    put(d, ["solve.m"], "x = 1;\n");
    expect(detectWorkspace(d).languages).toBe("Unknown");
  });
});

// intent-create writes state into the created intent's per-intent record dir.
function recordDirOf(p: string): string {
  const spaceCursor = join(p, "aidlc", "active-space");
  const space = existsSync(spaceCursor)
    ? readFileSync(spaceCursor, "utf-8").trim() || "default"
    : "default";
  const intentsDir = join(p, "aidlc", "spaces", space, "intents");
  const intentCursor = join(intentsDir, "active-intent");
  if (existsSync(intentCursor)) {
    const rec = readFileSync(intentCursor, "utf-8").trim();
    if (rec && existsSync(join(intentsDir, rec, "aidlc-state.md"))) {
      return join(intentsDir, rec);
    }
  }
  return join(p, "aidlc-docs");
}

function runIntentCreate(scope: string): { stderr: string; stateFile: string } {
  const p = createTestProject();
  tempDirs.push(p);
  const r = spawnSync(
    BUN,
    [UTIL, "intent-create", "--scope", scope, "--project-dir", p],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
  );
  expect(r.status).toBe(0);
  const sp = join(recordDirOf(p), "aidlc-state.md");
  return { stderr: r.stderr ?? "", stateFile: existsSync(sp) ? readFileSync(sp, "utf-8") : "" };
}

describe("t203 greenfield advisory (incremental scopes, no routing override)", () => {
  test("bugfix on an empty workspace stays Greenfield, RE SKIP, and emits the stderr advisory", () => {
    const { stderr, stateFile } = runIntentCreate("bugfix");
    expect(stateFile).toContain("- **Project Type**: Greenfield");
    // The greenfield RE-skip annotation in the Stages-to-Skip row. The shipped
    // annotation joins slug and reason with an em dash, so match the two ends
    // rather than transcribing the punctuation.
    expect(stateFile).toMatch(/\(reverse-engineering .* greenfield\)/);
    expect(stateFile).toMatch(/- \[ \] reverse-engineering .* SKIP/);
    expect(stderr).toContain('scope "bugfix"');
    expect(stderr.toLowerCase()).toContain("greenfield");
    expect(stderr).toContain("--project-type brownfield");
  });

  test.each(["refactor", "security-patch"])(
    "%s on an empty workspace also emits the advisory (all three incremental scopes covered)",
    (scope: string) => {
      const { stderr, stateFile } = runIntentCreate(scope);
      expect(stateFile).toContain("- **Project Type**: Greenfield");
      expect(stderr).toContain(`scope "${scope}"`);
      expect(stderr).toContain("usually targets existing code");
    },
  );

  test("poc on an empty workspace stays Greenfield and emits NO advisory (not an incremental scope)", () => {
    const { stderr, stateFile } = runIntentCreate("poc");
    expect(stateFile).toContain("- **Project Type**: Greenfield");
    expect(stderr).not.toContain("usually targets existing code");
  });
});

// Fix 3: AI-DLC's own whole files. Real Cursor installs: native config, which
// writes no root install.ts, and the complete copy runtime tree copied into the
// folder, which brings one.
const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const CURSOR_RELEASE = join(REPO_ROOT, "dist-release", "cursor");
const CURSOR_COPY_RUNTIME = join(REPO_ROOT, "dist", "cursor");
const CLAUDE_RELEASE = join(REPO_ROOT, "dist-release", "claude");

function configuredForCursor(prepare?: (d: string) => void): string {
  const d = tmp();
  expect(spawnSync("git", ["init", "-q", d]).status).toBe(0);
  prepare?.(d);
  const r = spawnSync(
    BUN,
    [INIT, "config", "--project-dir", d, "--from", CURSOR_RELEASE, "--harness", "cursor", "--mcp", "none"],
    { cwd: d, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
  );
  expect(r.status, r.stdout + r.stderr).toBe(0);
  return d;
}

/** The copy route: a complete runtime/<harness>/ tree copied into a folder. */
function copiedRuntime(release: string, into: string = tmp()): string {
  cpSync(release, into, { recursive: true });
  return into;
}

describe("t203 AI-DLC's own whole files are never the project's code", () => {
  test("an empty folder configured for Cursor scans Greenfield and gets no install.ts at its root", () => {
    const d = configuredForCursor();
    expect(existsSync(join(d, "install.ts"))).toBe(false);
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.languages).toBe("Unknown");
  });

  test("a project's own root install.ts beside a native Cursor setup is its code", () => {
    const d = configuredForCursor((project) => put(project, ["install.ts"], "export const install = 1;\n"));
    expect(readFileSync(join(d, "install.ts"), "utf-8")).toBe("export const install = 1;\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.languages).toBe("TypeScript");
  });

  test("a classic intent there starts Greenfield and skips Reverse Engineering", () => {
    const d = configuredForCursor();
    const r = spawnSync(
      BUN,
      [join(d, ".cursor", "tools", "aidlc-utility.ts"), "intent-create", "--scope", "classic", "--project-dir", d],
      { cwd: d, timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
    );
    expect(r.status, r.stderr).toBe(0);
    const state = readFileSync(join(recordDirOf(d), "aidlc-state.md"), "utf-8");
    expect(state).toContain("- **Project Type**: Greenfield");
    expect(state).toContain("- **Languages**: Unknown");
    expect(state).toMatch(/- \[ \] reverse-engineering .* SKIP/);
  });

  test("the complete Cursor runtime copied into an empty folder scans Greenfield", () => {
    const d = copiedRuntime(CURSOR_COPY_RUNTIME);
    expect(existsSync(join(d, "install.ts"))).toBe(true);
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.languages).toBe("Unknown");
  });

  test("the project's own code beside a Cursor install counts, and install.ts adds no language", () => {
    const d = copiedRuntime(CURSOR_COPY_RUNTIME);
    put(d, ["main.py"], "print(1)\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    // One .py and one counted .ts would report both languages.
    expect(scan.languages).toBe("Python");
  });

  test.each([
    ["no AI-DLC install", null],
    ["a Claude install, which does not claim it", CLAUDE_RELEASE],
  ])("a root install.ts with %s is the project's own code", (_label, release) => {
    const d = release ? copiedRuntime(release) : tmp();
    put(d, ["install.ts"], "export const install = 1;\n");
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Brownfield");
    expect(scan.languages).toBe("TypeScript");
  });

  test("a container folder holding only a Cursor install adds no nested hit", () => {
    const d = tmp();
    copiedRuntime(CURSOR_COPY_RUNTIME, join(d, "svc"));
    const scan = detectWorkspace(d);
    expect(scan.projectType).toBe("Greenfield");
    expect(scan.nestedRoot).toBeUndefined();
  });
});
